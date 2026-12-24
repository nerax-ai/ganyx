import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { ApiError } from './errors';
import type { RunService } from './runs';
import { compileSchema } from './validation';
import { nameSchema } from '@ganyx/contracts';
import { workerCompletionSchema, workerLeaseSchema, type WorkerLease, type WorkerCompletion } from './worker-contracts';
import { workerArtifactUploadSchema } from './worker-contracts';
import type { RunArtifactService } from './artifacts';

const identifier = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
const schema = z.record(z.string(), z.unknown());
const actionSchema = z.object({ id: nameSchema, description: z.string().min(1).max(4096), sideEffects: z.enum(['read', 'write', 'destructive']), inputSchema: schema, outputSchema: schema });
export const workerOptionsSchema = z.object({
  leaseTtlMs: z.number().int().min(100).max(60_000).default(30_000),
  actions: z.array(actionSchema.strict()).max(128),
  workers: z.array(z.object({ id: identifier, token: z.string().min(32).max(4096).regex(/^[A-Za-z0-9_-]+$/), actions: z.array(identifier).min(1).max(128), capacity: z.number().int().min(1).max(32).default(1) }).strict()).max(128),
}).strict();
export type WorkerOptions = z.input<typeof workerOptionsSchema>;
export type WorkerAction = z.infer<typeof actionSchema>;
type Status = 'queued' | 'leased' | 'running' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled' | 'uncertain';
type Row = { id: string; run_id: string; call_id: string; action_id: string; status: Status; worker_id: string | null; fence: number; lease_hash: string | null; expires_at: number | null };
type Scope = ReturnType<RunService['executionScope']>;
type Pending = { scope: Scope; input: unknown; signal: AbortSignal; detach: () => void; resolve: (value: unknown) => void; reject: (error: unknown) => void };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const conflict = () => new ApiError('worker_lease_conflict', 409, 'Worker lease is invalid or does not belong to this executor');
const uncertain = () => new ApiError('worker_execution_uncertain', 422, 'External execution disconnected; result or cleanup cannot be confirmed and will not be retried automatically');
const failed = () => new ApiError('worker_execution_failed', 422, 'External execution failed');
const boundedJson = (value: unknown) => {
  try {
    const encoded = JSON.stringify(value);
    if (encoded === undefined || Buffer.byteLength(encoded) > 128_000) throw new Error();
    return JSON.parse(encoded) as unknown;
  } catch { throw new ApiError('invalid_worker_payload', 422, 'Worker input and output must be size-limited JSON'); }
};

/** Optional trusted execution transport. RunService alone owns users, execution, budgets and history. */
export class WorkerService {
  readonly #actions = new Map<string, { definition: WorkerAction; input: ReturnType<typeof compileSchema>; output: ReturnType<typeof compileSchema> }>();
  readonly #workers = new Map<string, { hash: string; actions: Set<string>; capacity: number }>();
  readonly #pending = new Map<string, Pending>();
  #timer?: ReturnType<typeof setInterval>;
  readonly leaseTtlMs: number;
  #closed = false;
  constructor(readonly db: Database.Database, readonly runs: RunService, readonly artifacts: RunArtifactService, options?: WorkerOptions) {
    const parsed = workerOptionsSchema.parse(options ?? { actions: [], workers: [] });
    this.leaseTtlMs = parsed.leaseTtlMs;
    for (const definition of parsed.actions) {
      if (this.#actions.has(definition.id) || definition.inputSchema.type !== 'object') throw new Error('invalid_worker_actions');
      this.#actions.set(definition.id, { definition, input: compileSchema(definition.inputSchema), output: compileSchema(definition.outputSchema) });
    }
    const tokens = new Set<string>();
    for (const worker of parsed.workers) {
      const digest = hash(worker.token);
      if (this.#workers.has(worker.id) || tokens.has(digest) || worker.actions.some(id => !this.#actions.has(id)) || new Set(worker.actions).size !== worker.actions.length) throw new Error('invalid_worker_configuration');
      tokens.add(digest); this.#workers.set(worker.id, { hash: digest, actions: new Set(worker.actions), capacity: worker.capacity });
    }
    if ([...this.#actions.keys()].some(id => ![...this.#workers.values()].some(worker => worker.actions.has(id)))) throw new Error('worker_action_unavailable');
    db.transaction(() => {
      for (const row of db.prepare<[], Row>("SELECT * FROM worker_jobs WHERE status IN ('running', 'cancelling')").all()) this.#quarantine(row);
      db.prepare("UPDATE worker_jobs SET status = CASE WHEN status IN ('running', 'cancelling') THEN 'uncertain' ELSE 'cancelled' END, error_code = 'server_restarted', lease_hash = NULL, expires_at = NULL WHERE status IN ('queued', 'leased', 'running', 'cancelling')").run();
    })();
  }
  get enabled() { return this.#actions.size > 0; }
  actions(): WorkerAction[] { return structuredClone([...this.#actions.values()].map(action => action.definition)); }
  authenticate(token: string) {
    const digest = Buffer.from(hash(token), 'hex');
    for (const [id, worker] of this.#workers) if (timingSafeEqual(digest, Buffer.from(worker.hash, 'hex'))) return id;
    throw new ApiError('unauthenticated', 401, 'Worker authentication failed');
  }
  #worker(id: string) { const worker = this.#workers.get(id); if (!worker) throw new ApiError('unauthenticated', 401, 'Worker authentication failed'); return worker; }
  #row(id: string) { return this.db.prepare<[string], Row>('SELECT * FROM worker_jobs WHERE id = ?').get(id); }
  async dispatch(sessionId: string, callId: string, actionId: string, raw: unknown, options: { signal?: AbortSignal } = {}): Promise<unknown> {
    if (this.#closed) throw new ApiError('shutting_down', 503, 'Worker admission is closed');
    if (!callId || callId.length > 512) throw new ApiError('invalid_worker_call', 422, 'Invalid tool call identifier');
    const scope = this.runs.executionScope(sessionId), action = this.#actions.get(actionId);
    if (!action) throw new ApiError('worker_action_unavailable', 422, 'The deployer did not provide this execution action');
    const input = boundedJson(scope.scrub(raw));
    if (!action.input(input)) throw new ApiError('invalid_worker_input', 422, 'Input does not match the external action schema');
    if (this.db.prepare('SELECT id FROM worker_jobs WHERE run_id = ? AND call_id = ?').get(scope.runId, callId)) throw new ApiError('worker_call_conflict', 409, 'An external job cannot be submitted twice for the same tool call');
    if (this.#pending.size >= 256) throw new ApiError('worker_capacity_exceeded', 429, 'External job admission is full');
    if (this.db.prepare<[string], { count: number }>('SELECT count(*) AS count FROM worker_jobs WHERE run_id = ?').get(scope.runId)!.count >= 32) throw new ApiError('worker_call_limit', 429, 'External execution limit reached for this Run');
    const signal = options.signal ? AbortSignal.any([scope.signal, options.signal]) : scope.signal;
    signal.throwIfAborted(); scope.assertActive();
    const id = randomUUID();
    this.db.prepare("INSERT INTO worker_jobs (id, run_id, call_id, action_id, status, created_at) VALUES (?, ?, ?, ?, 'queued', ?)").run(id, scope.runId, callId, actionId, Date.now());
    const operation = new Promise((resolve, reject) => {
      const cancel = () => {
        const row = this.#row(id);
        if (row?.status === 'running') { this.db.prepare("UPDATE worker_jobs SET status = 'cancelling' WHERE id = ?").run(id); this.#emit(id, 'cancelling'); }
        else if (row?.status === 'queued' || row?.status === 'leased') this.#finish(id, 'cancelled', undefined, signal.reason);
      };
      this.#pending.set(id, { scope, input, signal, resolve, reject, detach: () => signal.removeEventListener('abort', cancel) });
      signal.addEventListener('abort', cancel, { once: true });
      this.#emit(id, 'queued');
      if (signal.aborted) cancel();
    });
    scope.own(operation);
    if (this.#pending.size && !this.#timer) {
      this.#timer = setInterval(() => this.#expire(), Math.min(1000, Math.max(25, this.leaseTtlMs / 4)));
      this.#timer.unref();
    }
    return operation;
  }
  claim(workerId: string) {
    const worker = this.#worker(workerId);
    this.#expire();
    // Fencing rejects stale results, but cannot prove an old remote process has stopped.
    if (this.db.prepare('SELECT key FROM platform_metadata WHERE key = ?').get(`worker-quarantine:${workerId}`)) return null;
    const occupied = this.db.prepare<[string], { count: number }>("SELECT count(*) AS count FROM worker_jobs WHERE worker_id = ? AND status IN ('leased', 'running', 'cancelling')").get(workerId)!.count;
    if (this.#closed || occupied >= worker.capacity) return null;
    for (const [id, pending] of this.#pending) {
      const row = this.#row(id);
      if (!row || row.status !== 'queued' || !worker.actions.has(row.action_id)) continue;
      try { pending.scope.assertActive(); pending.signal.throwIfAborted(); } catch (error) { this.#finish(id, 'cancelled', undefined, error); continue; }
      const leaseToken = randomBytes(32).toString('base64url'), fence = row.fence + 1, expiresAt = Date.now() + this.leaseTtlMs;
      this.db.prepare("UPDATE worker_jobs SET status = 'leased', worker_id = ?, fence = ?, lease_hash = ?, expires_at = ? WHERE id = ?").run(workerId, fence, hash(leaseToken), expiresAt, id);
      this.#emit(id, 'leased');
      if (pending.signal.aborted) return null;
      return { id, action: row.action_id, input: structuredClone(pending.input), scope: { runId: pending.scope.runId, sessionId: pending.scope.sessionId, ownerId: pending.scope.ownerId }, fence, leaseToken, expiresAt, leaseTtlMs: this.leaseTtlMs };
    }
    return null;
  }
  #lease(workerId: string, id: string, raw: WorkerLease) {
    this.#worker(workerId); this.#expire();
    const lease = workerLeaseSchema.parse(raw), row = this.#row(id);
    if (!row || row.worker_id !== workerId || row.fence !== lease.fence || !row.lease_hash || !timingSafeEqual(Buffer.from(row.lease_hash, 'hex'), Buffer.from(hash(lease.leaseToken), 'hex')) || !['leased', 'running', 'cancelling'].includes(row.status)) throw conflict();
    if (!this.#pending.has(id)) throw conflict();
    return row;
  }
  start(workerId: string, id: string, lease: WorkerLease) {
    const row = this.#lease(workerId, id, lease), pending = this.#pending.get(id)!;
    if (row.status !== 'leased') throw conflict();
    pending.scope.assertActive(); pending.signal.throwIfAborted();
    const expiresAt = Date.now() + this.leaseTtlMs;
    this.db.prepare("UPDATE worker_jobs SET status = 'running', expires_at = ? WHERE id = ?").run(expiresAt, id);
    this.#emit(id, 'running');
    return { expiresAt };
  }
  heartbeat(workerId: string, id: string, lease: WorkerLease) {
    const row = this.#lease(workerId, id, lease), cancelled = row.status === 'cancelling';
    const expiresAt = cancelled ? row.expires_at! : Date.now() + this.leaseTtlMs;
    this.db.prepare('UPDATE worker_jobs SET expires_at = ? WHERE id = ?').run(expiresAt, id);
    return { cancelled, expiresAt };
  }
  async saveArtifact(workerId: string, id: string, raw: unknown) {
    const input = workerArtifactUploadSchema.parse(raw);
    const check = () => {
      if (this.#lease(workerId, id, input).status !== 'running') throw conflict();
      this.#pending.get(id)!.signal.throwIfAborted();
    };
    check();
    return this.artifacts.create(this.#pending.get(id)!.scope.sessionId, input.artifact, `worker:${id}`, check);
  }
  complete(workerId: string, id: string, raw: WorkerCompletion) {
    const completion = workerCompletionSchema.passthrough().parse(raw), row = this.#lease(workerId, id, completion);
    if (!['running', 'cancelling'].includes(row.status)) throw conflict();
    const pending = this.#pending.get(id)!;
    // Completion acknowledges process cleanup, including a process that raced cancellation and finished normally.
    if (row.status === 'cancelling' || completion.outcome === 'cancelled') {
      this.#finish(id, 'cancelled', undefined, pending.signal.reason ?? new ApiError('worker_cancelled', 422, 'External execution was cancelled')); return;
    }
    if (completion.outcome === 'failed') { this.#finish(id, 'failed', undefined, failed()); return; }
    try {
      pending.scope.assertActive();
      const output = boundedJson(pending.scope.scrub(completion.output));
      if (!this.#actions.get(row.action_id)!.output(output)) throw new ApiError('invalid_worker_output', 422, 'Output does not match the external action schema');
      this.#finish(id, 'succeeded', output);
    } catch (error) { this.#finish(id, 'failed', undefined, error); throw error; }
  }
  #emit(id: string, status: Status, error?: unknown) {
    const row = this.#row(id), pending = this.#pending.get(id);
    if (row && pending) pending.scope.emit('worker_job', { jobId: id, action: row.action_id, status, fence: row.fence, ...(error instanceof ApiError ? { errorCode: error.code } : {}) });
  }
  #finish(id: string, status: Status, output?: unknown, error?: unknown) {
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.db.transaction(() => {
      if (status === 'uncertain') this.#quarantine(this.#row(id)!);
      this.db.prepare('UPDATE worker_jobs SET status = ?, error_code = ?, lease_hash = NULL, expires_at = NULL WHERE id = ?').run(status, error instanceof ApiError ? error.code : null, id);
    })();
    pending.detach(); this.#emit(id, status, error); this.#pending.delete(id);
    if (!this.#pending.size) { clearInterval(this.#timer); this.#timer = undefined; }
    if (status === 'succeeded') pending.resolve(output); else pending.reject(error ?? failed());
  }
  #quarantine(row: Row) {
    if (row.worker_id) this.db.prepare('INSERT INTO platform_metadata (key, value) VALUES (?, ?) ON CONFLICT DO NOTHING')
      .run(`worker-quarantine:${row.worker_id}`, JSON.stringify({ jobId: row.id, createdAt: Date.now() }));
  }
  #expire() {
    for (const [id] of this.#pending) {
      const row = this.#row(id);
      if (!row?.expires_at || row.expires_at > Date.now()) continue;
      if (row.status === 'leased') {
        this.db.prepare("UPDATE worker_jobs SET status = 'queued', worker_id = NULL, lease_hash = NULL, expires_at = NULL WHERE id = ?").run(id);
        this.#emit(id, 'queued');
      } else if (row.status === 'running' || row.status === 'cancelling') this.#finish(id, 'uncertain', undefined, uncertain());
    }
  }
  stop() { this.#closed = true; }
  close() {
    this.stop(); clearInterval(this.#timer);
    for (const [id] of this.#pending) {
      const started = ['running', 'cancelling'].includes(this.#row(id)!.status);
      this.#finish(id, started ? 'uncertain' : 'cancelled', undefined, started ? uncertain() : new ApiError('server_shutdown', 409, 'External execution admission is closed'));
    }
  }
}
