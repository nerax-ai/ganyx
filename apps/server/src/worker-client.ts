import { setTimeout as delay } from 'node:timers/promises';
import { workerClaimResultSchema, workerStartResultSchema, workerHeartbeatResultSchema, type WorkerJob, type WorkerCompletion } from './worker-contracts';
import { createRunArtifactSchema, runArtifactSchema, type RunArtifact, type CreateRunArtifact } from '@ganyx/contracts';

export interface WorkerHandlerContext {
  scope: WorkerJob['scope']; signal: AbortSignal;
  saveArtifact(input: CreateRunArtifact): Promise<RunArtifact>;
}
export type WorkerHandlers = Readonly<Record<string, (input: unknown, context: WorkerHandlerContext) => Promise<unknown>>>;
export interface WorkerClientOptions { url: string; token: string; handlers: WorkerHandlers; signal: AbortSignal; concurrency?: number; pollMs?: number }

/** A handler must not acknowledge cleanup it cannot prove. Stop heartbeats and let the host fence it. */
export class WorkerCleanupError extends Error {
  readonly code = 'worker_cleanup_uncertain';
  constructor() { super('worker_cleanup_uncertain'); }
}
// Stable across independently bundled client/handler entry points, unlike constructor identity.
const cleanupUncertain = (error: unknown) => error instanceof Error && (error as { code?: unknown }).code === 'worker_cleanup_uncertain';

/** Trusted handlers must settle only after their processes/I/O/effects are cleaned. This is not a sandbox. */
export async function runWorker(options: WorkerClientOptions): Promise<void> {
  const origin = new URL(options.url), concurrency = options.concurrency ?? 1, pollMs = options.pollMs ?? 250;
  if (origin.origin !== options.url || (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname))) ||
    !/^[A-Za-z0-9_-]{32,4096}$/.test(options.token) || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32 || !Number.isInteger(pollMs) || pollMs < 25 || pollMs > 10_000) throw new Error('invalid_worker_client_options');
  const group = new AbortController(), signal = AbortSignal.any([options.signal, group.signal]);
  const post = async (path: string, body: unknown, requestSignal?: AbortSignal): Promise<unknown> => {
    const response = await fetch(`${origin.origin}/internal/workers${path}`, { method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: requestSignal ? AbortSignal.any([requestSignal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000) });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`worker_protocol_http_${response.status}`); }
    if (response.status === 204) return;
    const reader = response.body?.getReader(); if (!reader) throw new Error('worker_protocol_empty_response');
    const chunks: Uint8Array[] = []; let size = 0;
    try {
      while (true) {
        const chunk = await reader.read(); if (chunk.done) break;
        size += chunk.value.byteLength; if (size > 160_000) throw new Error('worker_protocol_response_limit'); chunks.push(chunk.value);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } finally { await reader.cancel().catch(() => {}); }
  };
  const execute = async (job: WorkerJob) => {
    const handler = Object.hasOwn(options.handlers, job.action) ? options.handlers[job.action] : undefined;
    if (typeof handler !== 'function') throw new Error('worker_handler_missing');
    const lease = { fence: job.fence, leaseToken: job.leaseToken }, started = performance.now();
    workerStartResultSchema.parse(await post(`/${job.id}/start`, lease, signal));
    const controller = new AbortController(), heartbeatStop = new AbortController();
    const executionSignal = AbortSignal.any([signal, controller.signal]);
    let lost = false, finished = false, expiry: ReturnType<typeof setTimeout>;
    const renew = (sent: number) => {
      clearTimeout(expiry);
      expiry = setTimeout(() => { lost = true; controller.abort(new Error('worker_lease_lost')); }, Math.max(1, job.leaseTtlMs - (performance.now() - sent) - Math.min(25, job.leaseTtlMs / 10)));
    };
    renew(started);
    const heartbeat = (async () => {
      while (!finished) {
        await delay(Math.max(25, Math.floor(job.leaseTtlMs / 3)), undefined, { signal: heartbeatStop.signal });
        const sent = performance.now(), value = workerHeartbeatResultSchema.parse(await post(`/${job.id}/heartbeat`, lease, heartbeatStop.signal));
        renew(sent);
        if (value.cancelled) controller.abort(new Error('worker_cancelled'));
      }
    })().catch(() => { if (!finished) { lost = true; controller.abort(new Error('worker_lease_lost')); } });
    let completion: WorkerCompletion, uploadFailure: unknown;
    const uploads = new Set<Promise<RunArtifact>>();
    const drainUploads = async () => { while (uploads.size) await Promise.allSettled([...uploads]); };
    try {
      executionSignal.throwIfAborted();
      const output = await handler(structuredClone(job.input), { scope: structuredClone(job.scope), signal: executionSignal,
        saveArtifact(input) {
          executionSignal.throwIfAborted();
          if (finished) throw new Error('worker_job_finished');
          const operation = post(`/${job.id}/artifacts`, { ...lease, artifact: createRunArtifactSchema.parse(input) }, executionSignal).then(value => runArtifactSchema.parse(value));
          uploads.add(operation);
          void operation.then(() => uploads.delete(operation), error => { uploadFailure ??= error; uploads.delete(operation); });
          return operation;
        },
      });
      await drainUploads();
      if (uploadFailure) throw uploadFailure;
      const encoded = JSON.stringify(output);
      if (encoded === undefined || Buffer.byteLength(encoded) > 128_000) throw new Error('worker_output_limit');
      completion = executionSignal.aborted ? { ...lease, outcome: 'cancelled' } : { ...lease, outcome: 'succeeded', output: JSON.parse(encoded) };
    } catch (error) {
      await drainUploads();
      if (cleanupUncertain(error)) throw error;
      completion = { ...lease, outcome: executionSignal.aborted ? 'cancelled' : 'failed' };
    }
    finally { finished = true; heartbeatStop.abort(); await heartbeat; clearTimeout(expiry!); }
    if (lost) throw new Error('worker_lease_lost');
    await post(`/${job.id}/complete`, completion);
  };
  const lane = async () => {
    while (!signal.aborted) {
      const value = workerClaimResultSchema.parse(await post('/claim', {}, signal));
      if (value.job) await execute(value.job);
      else await delay(pollMs, undefined, { signal });
    }
  };
  let failure: unknown;
  await Promise.all(Array.from({ length: concurrency }, () => lane().catch(error => { if (!signal.aborted || cleanupUncertain(error)) { failure ??= error; group.abort(); } })));
  if (failure) throw failure;
}
