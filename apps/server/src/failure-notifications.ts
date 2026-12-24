import type Database from 'better-sqlite3';
import type { FailureNotification, Run } from '@ganyx/contracts';
import { noopLogger } from '@nerax-ai/logger';
import { createHttpTool } from './http-tools';
import { resourceTools } from './resource-authoring';
import type { ResourceService } from './resources';
import type { RunService } from './runs';
import type { InstanceService } from './instances';
import type { NetworkPolicy } from './network';
import { compileSchema } from './validation';
import { ApiError } from './errors';

const failureCodes = new Set(['invalid_output', 'timeout', 'budget_exceeded', 'history_limit', 'event_limit', 'worker_execution_uncertain', 'execution_failed']);
function payload(run: Pick<Run, 'id' | 'instanceId' | 'agentId' | 'error'>) {
  const code = run.error && failureCodes.has(run.error.code) ? run.error.code : 'execution_failed';
  return { title: 'Agent execution failed', body: code, data: { runId: run.id, instanceId: run.instanceId, agentId: run.agentId, status: 'failed', errorCode: code } };
}

export function resolveFailureNotification(resources: ResourceService, owner: string, configuration: FailureNotification) {
  const [resource] = resources.resolve(owner, [configuration.resource], configuration.connectionId ? { [configuration.resource.id]: configuration.connectionId } : {});
  if (!resource || resource.spec.kind !== 'openapi') throw new ApiError('invalid_failure_notification', 422, 'Failure notifications require an OpenAPI resource containing only one POST operation');
  const operations = resourceTools(resource.spec), operation = operations[0];
  if (operations.length !== 1 || !operation || operation.spec.method !== 'POST' || !compileSchema(operation.spec.inputSchema)({ body: payload({ id: 'run', instanceId: 'instance', agentId: 'agent' }) }))
    throw new ApiError('invalid_failure_notification', 422, 'Failure notification operation must accept fixed title, body and data metadata, without dynamic paths or task data');
  return { resource, operation };
}

type Row = { id: string; owner_id: string; token_id: string | null };
type NotificationStatus = NonNullable<Run['failureNotification']>['status'];

export class FailureNotificationService {
  readonly #active = new Map<string, { row: Row; run: Run; controller: AbortController }>();
  readonly #timer: ReturnType<typeof setInterval>;
  #closed = false;
  #flushing?: Promise<void>;
  constructor(readonly db: Database.Database, readonly runs: RunService, readonly instances: InstanceService, readonly resources: ResourceService, readonly network: NetworkPolicy) {
    // An interrupted HTTP write may already have reached the destination. Never replay it.
    db.prepare("UPDATE runs SET snapshot = json_set(snapshot, '$.failureNotification.status', 'uncertain', '$.failureNotification.errorCode', 'notification_interrupted') WHERE json_extract(snapshot, '$.failureNotification.status') = 'sending'").run();
    this.#timer = setInterval(() => { void this.flush().catch(() => console.error('Failure notification dispatch failed')); }, 1000);
    this.#timer.unref();
  }
  #authorize(row: Row, run: Run) {
    if (this.#closed) throw new ApiError('shutting_down', 503, 'The service is shutting down');
    this.runs.get(row.owner_id, run.id);
    const instance = this.instances.get(row.owner_id, run.instanceId), configured = instance.failureNotification, reference = run.failureNotification!.resource;
    if (instance.archived || !configured || configured.resource.id !== reference.id || configured.resource.revision !== reference.revision || configured.connectionId !== reference.bindingId)
      throw new ApiError('notification_revoked', 409, 'Instance notification was revoked or changed');
    this.instances.agents.require(row.owner_id, run.agentId, 'use');
    this.instances.connections.resolve(row.owner_id, run.connectionId, run.credentialRevision);
    if (row.token_id && !this.db.prepare('SELECT id FROM api_tokens WHERE id = ? AND owner_id = ? AND revoked = 0 AND expires_at > ?').get(row.token_id, row.owner_id, Date.now()))
      throw new ApiError('token_revoked', 409, 'Application authorization revoked');
    this.resources.revalidate(row.owner_id, [reference]);
    return resolveFailureNotification(this.resources, row.owner_id, configured);
  }
  #status(row: Row, status: NotificationStatus, errorCode?: string) {
    this.db.prepare("UPDATE runs SET snapshot = json_set(json_remove(snapshot, '$.failureNotification.errorCode'), '$.failureNotification.status', ?) WHERE id = ?").run(status, row.id);
    if (errorCode) this.db.prepare("UPDATE runs SET snapshot = json_set(snapshot, '$.failureNotification.errorCode', ?) WHERE id = ?").run(errorCode, row.id);
  }
  revalidate() {
    for (const row of this.db.prepare<[], Row>("SELECT id, owner_id, token_id FROM runs WHERE json_extract(snapshot, '$.failureNotification.status') = 'pending'").all()) {
      try { this.#authorize(row, this.runs.get(row.owner_id, row.id)); }
      catch { this.#status(row, 'skipped', 'notification_revoked'); }
    }
    for (const active of this.#active.values()) {
      try { this.#authorize(active.row, active.run); } catch (error) { active.controller.abort(error); }
    }
  }
  flush(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    return this.#flushing ??= this.#flush().finally(() => { this.#flushing = undefined; });
  }
  async #flush() {
    const rows = this.db.prepare<[], Row>("SELECT id, owner_id, token_id FROM runs WHERE status = 'failed' AND json_extract(snapshot, '$.failureNotification.status') = 'pending' ORDER BY created_at, id LIMIT 8").all();
    const results = await Promise.allSettled(rows.map(row => this.#deliver(row)));
    const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, 'notification_dispatch_failed');
  }
  async #deliver(row: Row) {
    const run = this.runs.get(row.owner_id, row.id);
    let resolved: ReturnType<typeof resolveFailureNotification>;
    try { resolved = this.#authorize(row, run); }
    catch { this.#status(row, 'skipped', 'notification_revoked'); return; }
    const controller = new AbortController();
    this.#active.set(row.id, { row, run, controller });
    this.#status(row, 'sending');
    try {
      const tool = createHttpTool({ ...resolved.resource, spec: resolved.operation.spec }, this.network,
        () => { this.#authorize(row, run); }, resolved.operation.request);
      const result = await tool.execute({ body: payload(run) }, { sessionId: run.sessionId, toolCallId: `notification:${run.id}`, workingDirectory: '', logger: noopLogger,
        signal: controller.signal, deadline: Date.now() + 5000 });
      this.#status(row, result.success ? 'sent' : 'uncertain', result.success ? undefined : 'notification_delivery_uncertain');
    } catch { this.#status(row, 'uncertain', 'notification_delivery_uncertain'); }
    finally { this.#active.delete(row.id); }
  }
  async close() {
    this.#closed = true; clearInterval(this.#timer);
    for (const { controller } of this.#active.values()) controller.abort();
    await this.#flushing;
  }
}
