import { historyScope, type HistoryGrant } from './applications';
import { rejectDeletedKey } from './deleted-run-keys';
import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { answerRunInteractionSchema, createRunSchema, runInteractionSchema, runSchema, type RunInteraction, type Run, type RunEvent, type CreateRun, type DecisionTrace, type EffectiveResource, type Instance } from '@ganyx/contracts';
import type { LanguageMessage } from '@synax-ai/sdk';
import type { InstanceService } from './instances';
import type { AgentService } from './agents';
import type { ConnectionService } from './connections';
import type { ExecutionInteraction, ExecutionResult, RunExecutor } from './execution';
import { ApiError, notFound } from './errors';
import { compileSchema } from './validation';
import { pageWindow, pageResult, type PageQuery } from './pagination';
import { effectiveResource, resourceSecrets, resourceCredentials, type ResourceService, type ResolvedResource } from './resources';
import { createBoundRedactor, createSecretRedactor, createTextStreamRedactor } from './redaction';
import { resolveFailureNotification } from './failure-notifications';
import type { EnvironmentService } from './environments';
import { requireDecisionConsent, type DecisionService } from './decision';

type Row = { id: string; owner_id: string; instance_id: string; session_id: string; connection_id: string; snapshot: string; status: Run['status']; request_hash: string; reserved_tokens: number; budget_day: string };
type Active = { ownerId: string; instanceId: string; instanceBinding: string; connectionId: string; agentId: string; tokenId?: string; environment?: { id: string; revision: number }; resources: EffectiveResource[]; scrub: <T>(value: T) => T; controller: AbortController; done: Promise<void>;
  scrubTool: <T>(value: T) => T;
  approvalScrub: <T>(value: T) => T; external: Set<Promise<unknown>>; externalFailure?: ApiError;
  interaction?: { value: RunInteraction; native: ExecutionInteraction; answering: boolean } };
export interface RunLimits { maxConcurrentPerUser?: number; maxConcurrent?: number; dailyTokens?: number }
const terminal = (status: Run['status']) => !['queued', 'running'].includes(status);
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const instanceBinding = (instance: Instance) => canonical([instance.revision, instance.connectionId, instance.resourceBindings ?? {}, instance.extensionConfigurations ?? {}, instance.environmentId ?? null]);
export const runRequestHash = (input: CreateRun) => createHash('sha256').update(canonical({ ...input, waitMs: undefined })).digest('hex');


export class RunService {
  readonly #active = new Map<string, Active>();
  #closed = false;
  constructor(readonly db: Database.Database, readonly agents: AgentService, readonly instances: InstanceService,
    readonly connections: ConnectionService, readonly resources: ResourceService, readonly executor: RunExecutor, readonly limits: RunLimits = {}, readonly decisionPolicy?: DecisionService['policy'], readonly environments?: EnvironmentService) {
    for (const row of db.prepare<[], Row>("SELECT * FROM runs WHERE status IN ('queued', 'running')").all()) {
      this.#settle(row, { ...JSON.parse(row.snapshot), status: 'interrupted', ...(row.status === 'queued' ? { usage: { inputTokens: 0, outputTokens: 0 } } : {}),
        error: { code: 'server_restarted', message: 'The server restarted and execution was interrupted; create a new session to retry' }, completedAt: Date.now() });
      db.prepare('UPDATE sessions SET interrupted = 1 WHERE id = ?').run(row.session_id);
    }
  }
  #row(owner: string, id: string): Row {
    const row = this.db.prepare<[string, string], Row>('SELECT * FROM runs WHERE owner_id = ? AND id = ?').get(owner, id);
    if (!row) throw notFound();
    return row;
  }
  get(owner: string, id: string) { return runSchema.parse(JSON.parse(this.#row(owner, id).snapshot)); }
  // A lifecycle hook may rewrite arguments after tool_use, even beyond the native preview.
  // Only persist the exact file contents the owner could inspect for this call.
  assertArtifactInput(runId: string, callId: string, name: string, input: unknown) {
    const rows = this.db.prepare<[string, string], { data: string }>(`SELECT data FROM run_events
      WHERE run_id = ? AND type = 'tool_use' AND json_extract(data, '$.toolCall.toolCallId') = ? LIMIT 2`).all(runId, callId);
    const call = rows.length === 1 && JSON.parse(rows[0]!.data).toolCall;
    if (call && call.toolName === name) {
      const original = typeof call.input === 'string' ? JSON.parse(call.input) : call.input;
      if (canonical(original) === canonical(input)) return;
    }
    throw new ApiError('artifact_input_changed', 409, 'Artifact arguments do not match the call under review; save rejected');
  }
  /** Host-only lookup. Native tool runIds are not platform Run ids; each Session has one active Run. */
  executionScope(sessionId: string) {
    const entry = [...this.#active].find(([id, active]) => this.get(active.ownerId, id).sessionId === sessionId);
    if (!entry) throw new ApiError('run_not_active', 409, 'The session has no active run');
    const [runId, active] = entry, run = this.get(active.ownerId, runId);
    const assertActive = () => {
      active.controller.signal.throwIfAborted();
      if (this.#active.get(runId) !== active || this.get(active.ownerId, runId).status !== 'running') throw new ApiError('run_not_active', 409, 'Execution has finished');
      this.agents.require(active.ownerId, active.agentId, 'use');
      this.connections.resolve(active.ownerId, active.connectionId, run.credentialRevision);
      this.environments?.assert(active.ownerId, active.environment);
      this.resources.revalidate(active.ownerId, active.resources);
    };
    assertActive();
    return { runId, ownerId: active.ownerId, sessionId, signal: active.controller.signal, assertActive, scrub: active.scrubTool,
      own: (operation: Promise<unknown>) => {
        active.external.add(operation);
        void operation.then(() => { active.external.delete(operation); }, error => {
          if (error instanceof ApiError && error.code === 'worker_execution_uncertain') { active.externalFailure = error; active.controller.abort(error); }
          active.external.delete(operation);
        });
      },
      emit: (type: 'worker_job' | 'artifact_created', data: unknown) => {
        if (this.#active.get(runId) !== active || terminal(this.get(active.ownerId, runId).status)) return;
        try { this.#append(runId, type, active.scrub(data)); } catch (error) { active.controller.abort(error); }
      } };
  }
  page(owner: string, query: PageQuery & { sessionId?: string; applicationId?:string; status?:Run['status']; instanceId?:string; source?:Run['source']; runId?:string; agentId?:string; from?:number; to?:number } = {}, grant?: HistoryGrant, user?:string) {
    const { limit, time, id } = pageWindow(query), scope = historyScope(grant,user);
    const filters = ['r.owner_id=?','(r.created_at,r.id)<(?,?)',scope.sql];
    const values: (string|number|null)[] = [owner,time,id,...scope.params];
    for (const [column,value] of [
      ['r.session_id',query.sessionId],['x.application_id',query.applicationId],['r.status',query.status],
      ['r.instance_id',query.instanceId],['r.id',query.runId],['r.agent_id',query.agentId],
      ["coalesce(json_extract(r.snapshot,'$.source'),iif(r.token_id IS NULL,'personal','api'))",query.source],
    ] as const) if (value) { filters.push(column+'=?'); values.push(value); }
    if (query.from !== undefined) { filters.push('r.created_at>=?'); values.push(query.from); }
    if (query.to !== undefined) { filters.push('r.created_at<=?'); values.push(query.to); }
    const rows = this.db.prepare<(string|number|null)[], Row>(`SELECT r.* FROM runs r JOIN instances i ON i.id=r.instance_id
      LEFT JOIN application_sessions x ON x.session_id=r.session_id WHERE ${filters.join(' AND ')}
      ORDER BY r.created_at DESC, r.id DESC LIMIT ?`).all(...values,limit+1);
    return pageResult(rows.map(row => runSchema.parse(JSON.parse(row.snapshot))), limit, run => [run.createdAt, run.id]);
  }
  eventCursor(owner: string, id: string): number {
    this.#row(owner, id);
    return this.db.prepare<[string], { sequence: number }>('SELECT coalesce(max(sequence), 0) AS sequence FROM run_events WHERE run_id = ?').get(id)!.sequence;
  }
  events(owner: string, id: string, after = 0, limit = 4096): RunEvent[] {
    this.#row(owner, id);
    return this.db.prepare<[string, number, number], { sequence: number; type: string; data: string; timestamp: number }>('SELECT sequence, type, data, timestamp FROM run_events WHERE run_id = ? AND sequence > ? ORDER BY sequence LIMIT ?')
      .all(id, after, limit).map(row => ({ ...row, runId: id, data: JSON.parse(row.data) }));
  }
  findIdempotent(owner: string, input: CreateRun, key?: string): Run | undefined {
    if (key !== undefined && !/^(?:[A-Za-z0-9._:-]{1,128}|@[a-f0-9]{64})$/.test(key)) throw new ApiError('invalid_idempotency_key', 400, 'Invalid idempotency key');
    if (key) {
      const existing = this.db.prepare<[string, string], Row>('SELECT * FROM runs WHERE owner_id = ? AND idempotency_key = ?').get(owner, key);
      if (existing) {
        if (existing.request_hash !== runRequestHash(input)) throw new ApiError('idempotency_conflict', 409, 'This idempotency key was used for another request');
        return this.get(owner, existing.id);
      }
      rejectDeletedKey(this.db, owner, key, runRequestHash(input));
    }
  }
  create(owner: string, raw: Partial<CreateRun> & { input: unknown }, key?: string, tokenId?: string,
    prepared?: { request: CreateRun; decision: DecisionTrace }, applicationId?: string): Run {
    if (this.#closed) throw new ApiError('shutting_down', 503, 'The service is shutting down');
    const input = createRunSchema.parse(raw);
    if (input.selection) throw new ApiError('decision_required', 409, 'Automatic selection requires the unified invocation service');
    const original = prepared?.request ?? input;
    const existing = this.findIdempotent(owner, original, key);
    if (existing) return existing;
    const hash = runRequestHash(original);
    const effective = input.instanceId ? this.instances.resolve(owner, input.instanceId) : this.instances.default(owner, this.agents.resolveReference(owner, input.agent!));
    const { instance, revision, connection } = effective;
    if (!this.db.prepare('SELECT 1 FROM users WHERE id=? AND enabled=1').get(owner))
      throw new ApiError('account_disabled',403,'Account is disabled');
    if (applicationId && !this.db.prepare('SELECT 1 FROM applications WHERE id=? AND owner_id=? AND enabled=1').get(applicationId,owner))
      throw new ApiError('application_disabled',403,'Application is disabled');
    if (input.guidance) {
      requireDecisionConsent(this.decisionPolicy, input.guidance.consent);
      if (!this.agents.allows(owner, instance.agentId, 'view')) throw new ApiError('decision_metadata_denied', 403, 'Run assistance requires permission to view the Agent');
    }
    if (!compileSchema(revision.definition.inputSchema)(input.input)) throw new ApiError('invalid_input', 422, 'Input does not match the Agent inputSchema');
    const credential = this.connections.resolve(owner, connection.id, connection.credentialRevision);
    const environment = instance.environmentId ? this.environments!.get(owner, instance.environmentId) : undefined;
    if (environment) this.environments!.assert(owner, environment);
    const resources = this.resources.resolve(owner, revision.definition.resources, this.instances.environmentBindings(owner, instance.environmentId, instance.resourceBindings ?? {}, revision.definition.resources), { configurations: instance.extensionConfigurations });
    const notification = instance.failureNotification ? resolveFailureNotification(this.resources, owner, instance.failureNotification).resource : undefined;
    const secrets = [credential.apiKey, ...Object.values(environment?.configuration ?? {}), ...resources.flatMap(resourceSecrets), ...(notification ? resourceSecrets(notification) : [])];
    const scrub = createBoundRedactor(secrets);
    const id = randomUUID(), sessionId = input.sessionId ?? randomUUID(), now = Date.now(), day = new Date(now).toISOString().slice(0, 10);
    const source = applicationId ? 'application' : !tokenId ? 'personal' :
      this.db.prepare('SELECT 1 FROM channel_bindings WHERE token_id=? LIMIT 1').get(tokenId) ? 'channel' : 'api';
    const snapshot: Run = runSchema.parse({ source, ...(applicationId ? {applicationId, externalUserId:input.externalUserId, externalSessionId:input.externalSessionId} : {}), id, instanceId: instance.id, sessionId, agentId: instance.agentId, revision: revision.revision,
      connectionId: connection.id, credentialRevision: connection.credentialRevision, model: connection.model, status: 'queued', input: scrub(input.input), createdAt: now,
      approvalMode: input.approvalMode,
      resources: resources.map(effectiveResource),
      toolDescriptors: scrub(resources.flatMap(resource => resource.spec.kind === 'extension' ? this.resources.extensions.toolDescriptors(resource.spec) : [])),
      ...(environment ? { environment: { id: environment.id, revision: environment.revision } } : {}),
      ...(notification ? { failureNotification: { resource: effectiveResource(notification), status: 'pending' as const } } : {}),
      ...(prepared ? { decision: prepared.decision } : {}) });
    let history: LanguageMessage[] = [];
    const concurrent = this.db.transaction(() => {
      // Another connection may have accepted or purged this key since the fast path.
      const prior = this.findIdempotent(owner, original, key);
      if (prior) return prior;
      if (notification) {
        const waiting = this.db.prepare<[string], { total: number; own: number }>("SELECT count(*) AS total, coalesce(sum(owner_id = ?), 0) AS own FROM runs WHERE json_extract(snapshot, '$.failureNotification.status') IN ('pending', 'sending')").get(owner)!;
        if (waiting.total >= 256 || waiting.own >= 32) throw new ApiError('notification_limit', 429, 'Pending failure notifications reached the limit; process them and retry or disable instance notifications');
      }
      // Resolve and bind the external conversation under the same writer lock as Run admission.
      const mapped = applicationId && input.externalSessionId ? this.db.prepare<[string,string,string],{session_id:string}>(
        'SELECT session_id FROM application_sessions WHERE application_id=? AND external_user_id=? AND external_session_id=?'
      ).get(applicationId,input.externalUserId!,input.externalSessionId) : undefined;
      if (mapped) snapshot.sessionId = mapped.session_id;
      const sessionId = snapshot.sessionId;
      if (input.sessionId || mapped) {
        const session = this.db.prepare<[string, string], { instance_id: string; messages: string; interrupted: number; application_id:string|null; external_user_id:string|null; external_session_id:string|null; archived:number|null }>(
          `SELECT s.instance_id,s.messages,s.interrupted,x.application_id,x.external_user_id,x.external_session_id,x.archived
          FROM sessions s LEFT JOIN application_sessions x ON x.session_id=s.id WHERE s.owner_id=? AND s.id=?`).get(owner,sessionId);
        if (!session || session.instance_id !== instance.id || (session.application_id ?? undefined) !== applicationId ||
            (session.external_user_id ?? undefined) !== input.externalUserId) throw notFound();
        if (session.archived) throw new ApiError('session_archived',409,'This session is archived; restore it first');
        if (session.external_session_id) snapshot.externalSessionId = session.external_session_id;
        const pinned = this.db.prepare<[string], { environment: string | null }>('SELECT environment FROM session_environments WHERE session_id = ?').get(sessionId);
        if ((pinned?.environment ?? null) !== (snapshot.environment ? JSON.stringify(snapshot.environment) : null)) throw new ApiError('session_environment_changed', 409, 'The environment or configuration version changed; create a new session');
        if (session.interrupted) throw new ApiError('session_interrupted', 409, 'Session execution was interrupted; create a new session');
        if (this.db.prepare("SELECT id FROM runs WHERE session_id = ? AND status IN ('queued', 'running')").get(sessionId)) throw new ApiError('session_busy', 409, 'This session already has an active run');
        history = JSON.parse(session.messages);
      } else { this.db.prepare('INSERT INTO sessions (id, owner_id, instance_id, created_at) VALUES (?, ?, ?, ?)').run(sessionId, owner, instance.id, now);
        if (applicationId) this.db.prepare('INSERT INTO application_sessions(session_id,application_id,external_user_id,external_session_id) VALUES(?,?,?,?)')
          .run(sessionId,applicationId,input.externalUserId ?? null,input.externalSessionId ?? null);
        this.db.prepare('INSERT INTO session_environments VALUES (?, ?)').run(sessionId, snapshot.environment ? JSON.stringify(snapshot.environment) : null);
      }
      const counts = this.db.prepare<[string], { total: number; own: number }>("SELECT count(*) AS total, coalesce(sum(owner_id = ?), 0) AS own FROM runs WHERE status IN ('queued', 'running')").get(owner)!;
      if (counts.total >= (this.limits.maxConcurrent ?? 64) || counts.own >= (this.limits.maxConcurrentPerUser ?? 4)) throw new ApiError('concurrency_exceeded', 429, 'Concurrent execution limit reached');
      this.db.prepare('INSERT INTO usage_budgets (owner_id, day) VALUES (?, ?) ON CONFLICT DO NOTHING').run(owner, day);
      const budget = this.db.prepare<[string, string], { consumed: number; reserved: number }>('SELECT consumed, reserved FROM usage_budgets WHERE owner_id = ? AND day = ?').get(owner, day)!;
      if (budget.consumed + budget.reserved + input.maxTotalTokens > (this.limits.dailyTokens ?? 1_000_000)) throw new ApiError('budget_exceeded', 429, 'Daily token budget reached');
      this.db.prepare('UPDATE usage_budgets SET reserved = reserved + ? WHERE owner_id = ? AND day = ?').run(input.maxTotalTokens, owner, day);
      this.db.prepare('INSERT INTO runs (id, owner_id, instance_id, session_id, agent_id, connection_id, credential_revision, snapshot, status, request_hash, idempotency_key, budget_day, reserved_tokens, created_at, token_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, owner, instance.id, sessionId, instance.agentId, connection.id, connection.credentialRevision, JSON.stringify(snapshot), 'queued', hash, key ?? null, day, input.maxTotalTokens, now, tokenId ?? null);
      this.#append(id, 'queued', { status: 'queued' });
      if (prepared) this.#append(id, 'decision', prepared.decision);
    }).immediate();
    if (concurrent) return concurrent;
    const controller = new AbortController();
    const approvalScrub = createBoundRedactor([credential.apiKey, ...resources.flatMap(resourceCredentials), ...(notification ? resourceCredentials(notification) : [])]);
    const active: Active = { ownerId: owner, instanceId: instance.id, instanceBinding: instanceBinding(instance), connectionId: connection.id, agentId: instance.agentId, tokenId, environment: snapshot.environment, resources: snapshot.resources!, scrub, scrubTool: createBoundRedactor(secrets, 'tool'), approvalScrub, controller, external: new Set(), done: Promise.resolve() };
    this.#active.set(id, active);
    controller.signal.addEventListener('abort', () => this.#setInteraction(owner, id, null), { once: true });
    active.done = Promise.resolve().then(() => this.#execute(owner, snapshot, revision.definition, credential, history, input, controller, scrub, resources, secrets));
    return snapshot;
  }
  async #execute(owner: string, snapshot: Run, definition: import('@ganyx/contracts').AgentDefinition, connection: ReturnType<ConnectionService['resolve']>, history: LanguageMessage[], input: CreateRun, controller: AbortController, scrub: <T>(value: T) => T, resources: ResolvedResource[], secrets: string[]) {
    let started = false;
    const diagnostic = createSecretRedactor(secrets);
    const streams = new Map<string, ReturnType<typeof createTextStreamRedactor>>();
    // Bound both latency and write amplification without relaxing the event quotas.
    let batch: { type: string; metadata: string; delta: string } | undefined;
    let batchTimer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      if (!batch) return;
      clearTimeout(batchTimer);
      const { type, metadata, delta } = batch;
      batch = undefined;
      let stream = streams.get(type);
      if (!stream) { stream = createTextStreamRedactor(secrets); streams.set(type, stream); }
      const ready = stream.write(delta);
      if (ready) this.#append(snapshot.id, type, { ...scrub(JSON.parse(metadata)), delta: ready });
    };
    const finish = (type: string) => {
      const delta = streams.get(type)?.flush();
      if (delta) this.#append(snapshot.id, type, { type, delta });
      streams.delete(type);
    };
    const timer = setTimeout(() => controller.abort(new ApiError('timeout', 409, 'Execution deadline exceeded')), input.timeoutMs);
    try {
      controller.signal.throwIfAborted();
      this.agents.require(owner, snapshot.agentId, 'use');
      this.connections.resolve(owner, snapshot.connectionId, snapshot.credentialRevision);
      this.environments?.assert(owner, snapshot.environment);
      this.resources.revalidate(owner, snapshot.resources ?? []);
      this.#update({ ...snapshot, status: 'running', failureNotification: this.get(owner, snapshot.id).failureNotification });
      this.#append(snapshot.id, 'running', { status: 'running' });
      started = true;
      const result: ExecutionResult = await this.executor.execute({ ownerId: owner, runId: snapshot.id, sessionId: snapshot.sessionId, definition, connection, history,
        environmentNotes: snapshot.environment ? this.environments!.get(owner, snapshot.environment.id).notes : undefined,
        environmentConfiguration: snapshot.environment ? this.environments!.get(owner, snapshot.environment.id).configuration : undefined,
        input: input.input, signal: controller.signal, timeoutMs: input.timeoutMs, maxTotalTokens: input.maxTotalTokens, resources, approvalMode: input.approvalMode, guidance: input.guidance,
        setInteraction: native => {
          flush();
          const name = native?.context?.toolName;
          // A remote tool can use the same display name. Only mark a pinned storage contribution.
          const storage = native?.kind === 'approval' && (name === 'save_project' || name === 'save_artifact')
            && resources.some(({ spec }) => spec.kind === 'extension' && spec.pluginId === '@ganyx-artifacts/storage'
              && spec.contributions.some(entry => entry.use === `@ganyx-artifacts/storage/${name}`));
          this.#setInteraction(owner, snapshot.id, native, snapshot.createdAt + input.timeoutMs, storage);
        },
        assertResources: () => { controller.signal.throwIfAborted(); this.connections.resolve(owner,snapshot.connectionId,snapshot.credentialRevision); this.environments?.assert(owner, snapshot.environment); this.resources.revalidate(owner, snapshot.resources ?? []);
          if (input.guidance && !this.agents.allows(owner, snapshot.agentId, 'view')) throw new ApiError('decision_metadata_denied', 403, 'View permission for run assistance was revoked'); } }, event => {
        if (controller.signal.aborted || !this.#active.has(snapshot.id)) return;
        try {
          if (['text_delta', 'thinking_delta'].includes(event.type) && typeof event.delta === 'string') {
            const metadata = JSON.stringify({ ...event, delta: undefined });
            if (batch && batch.metadata !== metadata) flush();
            if (!batch) {
              batch = { type: event.type, metadata, delta: '' };
              batchTimer = setTimeout(() => {
                if (controller.signal.aborted) return;
                try { flush(); } catch (error) { controller.abort(error); }
              }, 50);
            }
            batch.delta += event.delta;
            if (batch.delta.length >= 512) flush();
          } else {
            flush();
            if (event.type === 'text' || event.type === 'thinking') finish(`${event.type}_delta`);
            const diagnosticEvent = event.isError === true || ['error', 'warning', 'log', 'diagnostic', 'tool_progress'].includes(event.type);
            this.#append(snapshot.id, event.type, diagnosticEvent ? diagnostic(event) : scrub(event));
          }
        }
        catch (error) { controller.abort(error); }
      });
      await this.#drainExternal(snapshot.id);
      controller.signal.throwIfAborted();
      flush();
      for (const type of streams.keys()) finish(type);
      this.resources.revalidate(owner, snapshot.resources ?? []);
      let output: unknown = result.text;
      if (definition.outputSchema) {
        try { output = JSON.parse(result.text); } catch { throw new ApiError('invalid_output', 422, 'The model did not return valid structured output'); }
        if (!compileSchema(definition.outputSchema)(output)) throw new ApiError('invalid_output', 422, 'Model output does not match outputSchema');
      }
      if (Buffer.byteLength(JSON.stringify(result.messages)) > 2_000_000) throw new ApiError('history_limit', 422, 'Session history exceeds the size limit; create a new session');
      const usage = result.usage ?? { inputTokens: input.maxTotalTokens, outputTokens: 0, estimated: true };
      const safeOutput = scrub(output);
      this.#settle(this.#row(owner, snapshot.id), { ...snapshot, status: 'succeeded', output: safeOutput,
        text: typeof safeOutput === 'string' && !definition.outputSchema ? safeOutput : JSON.stringify(safeOutput), usage, completedAt: Date.now() }, scrub(result.messages));
    } catch (error) {
      // Keep completed, safe deltas on ordinary provider failure; never
      // persist a held credential prefix from an interrupted stream.
      if (!controller.signal.aborted) {
        try { flush(); } catch (cause) { controller.abort(cause); }
      }
      await this.#drainExternal(snapshot.id);
      const externalFailure = this.#active.get(snapshot.id)?.externalFailure;
      const reason = externalFailure ?? (error instanceof ApiError && error.code === 'worker_execution_uncertain' ? error : controller.signal.aborted ? controller.signal.reason : error);
      const api = reason instanceof ApiError ? reason : new ApiError('execution_failed', 422, 'Agent execution failed; check model and resource connections');
      const status = api.code === 'server_shutdown' ? 'interrupted' : controller.signal.aborted && !['worker_execution_uncertain', 'timeout', 'event_limit'].includes(api.code) ? 'cancelled' : 'failed';
      this.#settle(this.#row(owner, snapshot.id), { ...snapshot, status, ...(!started ? { usage: { inputTokens: 0, outputTokens: 0 } } : {}), error: diagnostic({ code: api.code, message: api.message }), completedAt: Date.now() });
      if (status === 'interrupted') this.db.prepare('UPDATE sessions SET interrupted = 1 WHERE id = ?').run(snapshot.sessionId);
    } finally {
      clearTimeout(batchTimer);
      clearTimeout(timer);
      this.#active.delete(snapshot.id);
    }
  }
  async #drainExternal(id: string) {
    const active = this.#active.get(id);
    while (active?.external.size) await Promise.allSettled([...active.external]);
  }
  #update(value: Run) { this.db.prepare('UPDATE runs SET status = ?, snapshot = ? WHERE id = ?').run(value.status, JSON.stringify(runSchema.parse(value)), value.id); }
  #insertEvent?: Database.Statement<[string, string, string, number, string, number, number]>;
  #append(id: string, type: string, data: unknown, final = false) {
    if (!/^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(type)) throw new ApiError('invalid_event', 422, 'Invalid execution event type');
    const value = JSON.stringify(data);
    // Allocate a sequence and check capacity in the same SQLite write. A trigger
    // updates the counters even when a different connection appends an event.
    this.#insertEvent ??= this.db.prepare(`INSERT INTO run_events
      SELECT ?, coalesce(sequence, 0) + 1, ?, ?, ? FROM (SELECT 1)
      LEFT JOIN run_event_totals ON run_id = ?
      WHERE ? OR (coalesce(sequence, 0) < 4094 AND coalesce(bytes, 0) + ? <= 4000000)`);
    if (!this.#insertEvent.run(id, type, value, Date.now(), id, Number(final), Buffer.byteLength(value)).changes)
      throw new ApiError('event_limit', 422, 'Execution event exceeds the size limit');
  }
  #settle(row: Row, value: Run, messages?: LanguageMessage[]) {
    this.db.transaction(() => {
      if (terminal(row.status)) return;
      const notification = this.get(row.owner_id, row.id).failureNotification;
      this.#update({ ...value, interaction: undefined, ...(notification ? { failureNotification: { ...notification, status: value.status === 'failed' && notification.status !== 'skipped' ? 'pending' : 'skipped' } } : {}) });
      if (messages !== undefined) this.db.prepare('UPDATE sessions SET messages = ? WHERE id = ?').run(JSON.stringify(messages), value.sessionId);
      this.#append(row.id, value.status, { status: value.status, ...(value.error ? { error: value.error } : {}) }, true);
      const consumed = value.usage ? value.usage.inputTokens + value.usage.outputTokens : row.reserved_tokens;
      this.db.prepare('UPDATE usage_budgets SET reserved = max(0, reserved - ?), consumed = consumed + ? WHERE owner_id = ? AND day = ?').run(row.reserved_tokens, consumed, row.owner_id, row.budget_day);
    }).immediate();
  }
  async wait(owner: string, id: string, waitMs = 30_000): Promise<Run> {
    this.#row(owner, id);
    const active = this.#active.get(id);
    if (active) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([active.done, new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); })]); }
      finally { if (timer) clearTimeout(timer); }
    }
    return this.get(owner, id);
  }
  async cancel(owner: string, id: string) {
    this.#row(owner, id);
    this.#active.get(id)?.controller.abort(new ApiError('user_cancelled', 409, 'Execution cancelled by the user'));
    return this.wait(owner, id);
  }
  #setInteraction(owner: string, id: string, native: ExecutionInteraction | null, expiresAt?: number, storage = false) {
    const active = this.#active.get(id);
    if (!active || (native && active.controller.signal.aborted)) return;
    try {
      const current = this.get(owner, id);
      if (native) {
        if (current.approvalMode !== 'interactive') throw new ApiError('interaction_unavailable', 409, 'Human interaction is not enabled for this run');
        this.#assertPendingInstance(active);
        const safe = active.scrub({ prompt: native.prompt, context: native.context, allowedResponses: native.allowedResponses });
        // Check model-supplied parameters before tool-only configuration injection.
        if (native.kind === 'approval' && typeof native.context?.inputPreview === 'string') {
          const preview = active.approvalScrub(native.context.inputPreview);
          if (preview !== native.context.inputPreview) throw new ApiError('approval_parameters_hidden', 409, 'Arguments contain secrets and cannot be safely approved');
          safe.context = { ...safe.context, inputPreview: preview };
        }
        if (JSON.stringify(safe.allowedResponses) !== JSON.stringify(native.allowedResponses)) throw new ApiError('interaction_unavailable', 409, 'Interaction options contain secrets and cannot be displayed safely');
        const context = Object.fromEntries(['toolName', 'sideEffects', 'inputPreview'].flatMap(key => typeof safe.context?.[key] === 'string'
          ? [[key, safe.context[key].slice(0, key === 'toolName' ? 256 : key === 'sideEffects' ? 64 : 2048)]] : []));
        if (storage) {
          const id = native.context?.toolCallId;
          if (typeof id !== 'string' || !id || id.length > 512 || safe.context?.toolCallId !== id)
            throw new ApiError('interaction_unavailable', 409, 'Cannot verify the artifact call');
          context.artifactCallId = id;
        }
        const value = runInteractionSchema.parse({ requestId: randomUUID(), kind: native.kind, prompt: safe.prompt.slice(0, 4096),
          context, allowedResponses: safe.allowedResponses, createdAt: Date.now(), expiresAt });
        this.db.transaction(() => { this.#append(id, 'interaction_requested', value); this.#update({ ...current, interaction: value }); })();
        active.interaction = { value, native, answering: false };
      } else if (active.interaction) {
        const requestId = active.interaction.value.requestId;
        // The two reserved event slots cover this bounded closure and the terminal event.
        this.db.transaction(() => { this.#append(id, 'interaction_closed', { requestId }, true); this.#update({ ...current, interaction: undefined }); })();
        active.interaction = undefined;
      }
    } catch (error) { active.controller.abort(error); }
  }
  async answerInteraction(owner: string, id: string, raw: { requestId: string; response: string }) {
    const value = answerRunInteractionSchema.parse(raw), run = this.get(owner, id), active = this.#active.get(id), pending = active?.interaction;
    if (!active || terminal(run.status) || active.controller.signal.aborted || !pending || pending.value.requestId !== value.requestId || pending.answering || Date.now() >= pending.value.expiresAt)
      throw new ApiError('interaction_stale', 409, 'This request has ended, expired or been handled; refresh the current run');
    if ((pending.value.kind === 'approval' && !['yes', 'no'].includes(value.response)) ||
      (pending.value.allowedResponses?.length && !pending.value.allowedResponses.includes(value.response)))
      throw new ApiError('invalid_interaction_answer', 400, 'Answer is not among the options allowed by this request');
    if (run.applicationId && !this.db.prepare(`SELECT 1 FROM api_tokens t JOIN application_tokens x ON t.id=x.token_id
      WHERE t.id=? AND t.owner_id=? AND x.application_id=? AND t.revoked=0 AND t.expires_at>?`)
      .get(active.tokenId,owner,run.applicationId,Date.now())) throw new ApiError('interaction_stale',409,'Application credentials are no longer valid');
    this.agents.require(owner, run.agentId, 'use');
    this.connections.resolve(owner, run.connectionId, run.credentialRevision);
    this.resources.revalidate(owner, run.resources ?? []);
    this.#assertPendingInstance(active);
    pending.answering = true;
    try {
      // Persist intent before releasing the native gate. A crash never makes an uncertain answer auto-replay.
      this.#append(id, 'interaction_answer_submitted', { requestId: value.requestId, actorId: owner, response: active.scrub(value.response) });
      if (!await pending.native.answer(value.response)) throw new ApiError('interaction_stale', 409, 'The native request is no longer valid; refresh the current run');
      this.#append(id, 'interaction_answered', { requestId: value.requestId, actorId: owner });
      if (active.interaction === pending) { active.interaction = undefined; this.#update({ ...this.get(owner, id), interaction: undefined }); }
      return this.get(owner, id);
    } catch (error) {
      active.controller.abort(new ApiError('interaction_failed', 409, 'Human interaction could not be completed safely; execution stopped'));
      throw error instanceof ApiError ? error : new ApiError('interaction_stale', 409, 'The native request is no longer valid; refresh the current run');
    }
  }
  #assertPendingInstance(active: Active) {
    const instance = this.instances.get(active.ownerId, active.instanceId);
    if (instance.archived || instanceBinding(instance) !== active.instanceBinding) {
      const error = new ApiError('interaction_stale', 409, 'Instance configuration changed; the old approval cannot proceed');
      active.controller.abort(error); throw error;
    }
  }
  revalidatePendingInstances() {
    for (const active of this.#active.values()) if (active.interaction) { try { this.#assertPendingInstance(active); } catch { /* cancellation owns cleanup */ } }
  }
  invalidateOwner(owner:string) {
    for(const item of this.#active.values())if(item.ownerId===owner)item.controller.abort(new ApiError('account_disabled',403,'Account is disabled'));
  }
  invalidateApplication(owner:string,id:string) {
    for(const [runId,item] of this.#active)if(item.ownerId===owner&&this.get(owner,runId).applicationId===id)
      item.controller.abort(new ApiError('application_disabled',403,'Application is disabled'));
  }
  invalidateConnection(owner: string, id: string) {
    for (const active of this.#active.values()) if (active.ownerId === owner && active.connectionId === id) active.controller.abort(new ApiError('credential_revoked', 409, 'Model connection or credentials were revoked'));
  }
  invalidateInstance(owner: string, id: string) {
    for (const active of this.#active.values()) if (active.ownerId === owner && active.instanceId === id) active.controller.abort(new ApiError('instance_archived', 409, 'Instance is archived'));
  }
  invalidateToken(owner: string, id: string) {
    for (const active of this.#active.values()) if (active.ownerId === owner && active.tokenId === id) active.controller.abort(new ApiError('token_revoked', 409, 'Application token was revoked'));
  }
  revalidateAgent(id: string) {
    for (const active of this.#active.values()) if (active.agentId === id && !this.agents.allows(active.ownerId, id, 'use')) active.controller.abort(new ApiError('access_revoked', 409, 'Agent use permission was revoked'));
  }
  revalidateResources() {
    for (const active of this.#active.values()) {
      try {
        this.environments?.assert(active.ownerId, active.environment);
        if ((this.instances.get(active.ownerId, active.instanceId).environmentId ?? null) !== (active.environment?.id ?? null)) throw new ApiError('environment_changed', 409, 'Instance environment changed');
        this.resources.revalidate(active.ownerId, active.resources);
      }
      catch { active.controller.abort(new ApiError('resource_revoked', 409, 'Resource access, version or tool credentials were revoked')); }
    }
  }
  async close() {
    this.#closed = true;
    const pending = [...this.#active.values()];
    for (const active of pending) active.controller.abort(new ApiError('server_shutdown', 409, 'Service shutdown interrupted execution'));
    await Promise.all(pending.map(active => active.done));
  }
}
