import { randomUUID, createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from '@hono/zod-openapi';
import { createRunSchema, decisionPolicySchema, decisionSelectionSchema, jsonValueSchema, runSchema, type Run } from '@ganyx/contracts';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const price = z.object({ inputPerMillion: z.number().min(0).max(1_000_000), outputPerMillion: z.number().min(0).max(1_000_000) }).strict();
const origin = z.url().refine(value => {
  const url = new URL(value);
  return !url.username && !url.password && !url.search && !url.hash && url.pathname === '/' &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)));
});
export const benchmarkConfigSchema = z.object({
  origin, instanceIds: decisionSelectionSchema.shape.instanceIds, directInstanceId: id,
  rules: z.array(z.object({ includes: z.string().min(1).max(256), instanceId: id }).strict()).max(32).default([]),
  consent: decisionSelectionSchema.shape.consent,
  fallbackInstanceId: decisionSelectionSchema.shape.fallbackInstanceId,
  samples: z.array(z.object({ id, input: jsonValueSchema, context: decisionSelectionSchema.shape.context,
    expected: z.union([z.object({ text: z.string().max(64_000) }).strict(), z.object({ output: jsonValueSchema }).strict()
      .refine(value => Object.hasOwn(value, 'output'))]),
  }).strict()).min(1).max(100),
  repetitions: z.number().int().min(1).max(10).default(1),
  maxTotalTokens: createRunSchema.shape.maxTotalTokens.default(1024),
  timeoutMs: createRunSchema.shape.timeoutMs.default(30_000),
  requestTimeoutMs: z.number().int().min(100).max(60_000).default(10_000),
  currency: z.string().regex(/^[A-Z]{3}$/).default('USD'),
  connectionPrices: z.record(id, price).default({}), decisionPrice: price.optional(),
}).strict().refine(value => value.instanceIds.includes(value.directInstanceId) && value.rules.every(rule => value.instanceIds.includes(rule.instanceId)) &&
  (!value.fallbackInstanceId || value.instanceIds.includes(value.fallbackInstanceId)), 'All routes must reference candidate instances')
  .refine(value => new Set(value.samples.map(sample => sample.id)).size === value.samples.length, 'Sample IDs must be unique');
type Config = z.output<typeof benchmarkConfigSchema>;
type Mode = 'direct' | 'rules' | 'decision';
type Cost = { model: number | null; decision: number | null; total: number | null };
type Trial = {
  mode: Mode; sampleId: string; repetition: number; latencyMs: number;
  outcome: 'correct' | 'incorrect' | 'run_failed' | 'request_rejected' | 'uncertain';
  runId?: string; sessionId?: string; instanceId?: string; revision?: number; connectionId?: string; credentialRevision?: number;
  usage?: Run['usage']; decisionUsage?: NonNullable<Run['decision']>['usage']; decisionOutcome?: 'selected' | 'fallback';
  cleanup?: 'terminal' | 'uncertain'; httpStatus?: number; cost: Cost;
};
const modes: Mode[] = ['direct', 'rules', 'decision'];
const terminal = (run: Run) => !['queued', 'running'].includes(run.status);
class HttpFailure extends Error { constructor(readonly status: number) { super('benchmark_http_error'); } }

async function readJson(response: Response) {
  if (!response.body || !response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
    await response.body?.cancel(); throw new Error('invalid_benchmark_response');
  }
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read(); if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 1_048_576) throw new Error('benchmark_response_too_large');
      chunks.push(chunk.value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } finally { await reader.cancel().catch(() => {}); }
}

function costs(config: Config, mode: Mode, run?: Run): Cost {
  const estimate = (usage: { inputTokens: number; outputTokens: number } | undefined, rates: z.output<typeof price> | undefined) =>
    usage && rates ? (usage.inputTokens * rates.inputPerMillion + usage.outputTokens * rates.outputPerMillion) / 1_000_000 : null;
  const model = estimate(run?.usage, run ? config.connectionPrices[run.connectionId] : undefined);
  const decision = mode === 'decision' ? estimate(run?.decision?.usage, config.decisionPrice) : 0;
  return { model, decision, total: model !== null && decision !== null ? model + decision : null };
}

function summarize(trials: Trial[], planned: number) {
  const latencies = trials.map(trial => trial.latencyMs).sort((a, b) => a - b);
  const percentile = (fraction: number) => latencies.length ? latencies[Math.ceil(latencies.length * fraction) - 1]! : null;
  const sum = (key: keyof Cost) => trials.length && trials.every(trial => trial.cost[key] !== null) ? trials.reduce((total, trial) => total + trial.cost[key]!, 0) : null;
  const correct = trials.filter(trial => trial.outcome === 'correct').length;
  return { planned, attempted: trials.length, correct, successRate: trials.length ? correct / trials.length : null,
    p50Ms: percentile(0.5), p95Ms: percentile(0.95), cost: { model: sum('model'), decision: sum('decision'), total: sum('total') } };
}

/** A sequential HTTP client, not a platform execution engine. Each attempt creates exactly one new Run/Session. */
export async function runDecisionBenchmark(raw: unknown, options: { token: string; allowModelCalls: boolean; signal?: AbortSignal }) {
  if (!options.allowModelCalls) throw new Error('model_calls_not_allowed');
  const parsed = benchmarkConfigSchema.safeParse(raw);
  if (!parsed.success || Buffer.byteLength(JSON.stringify(raw)) > 1_048_576) throw new Error('invalid_benchmark_configuration');
  if (!/^[A-Za-z0-9_-]{1,4096}$/.test(options.token)) throw new Error('invalid_benchmark_token');
  const config = parsed.data, base = new URL(config.origin).origin;
  const request = async (method: string, path: string, body?: unknown, signal?: AbortSignal, key?: string) => {
    const response = await fetch(base + path, { method, redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(config.requestTimeoutMs)]) : AbortSignal.timeout(config.requestTimeoutMs),
      headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) { await response.body?.cancel(); throw new HttpFailure(response.status); }
    return readJson(response);
  };
  const policy = decisionPolicySchema.parse(await request('GET', '/v1/decision-policy', undefined, options.signal));
  if (!policy.enabled || policy.id !== config.consent.policyId) throw new Error('decision_policy_changed');
  const trials: Trial[] = [];
  let stopped = false, sampleIndex = 0;
  outer: for (let repetition = 1; repetition <= config.repetitions; repetition++) {
    for (const sample of config.samples) {
      const offset = sampleIndex++ % modes.length;
      for (const mode of [...modes.slice(offset), ...modes.slice(0, offset)]) {
        if (options.signal?.aborted) { stopped = true; break outer; }
        const started = performance.now();
        const signal = AbortSignal.any([AbortSignal.timeout(config.timeoutMs + policy.timeoutMs + 1000), ...(options.signal ? [options.signal] : [])]);
        let run: Run | undefined, outcome: Trial['outcome'] = 'uncertain', cleanup: Trial['cleanup'], httpStatus: number | undefined;
        try {
          const instanceId = mode === 'rules' ? config.rules.find(rule => sample.context.includes(rule.includes))?.instanceId ?? config.directInstanceId : config.directInstanceId;
          const body = createRunSchema.parse({ input: sample.input, approvalMode: 'deny', waitMs: 0, timeoutMs: config.timeoutMs, maxTotalTokens: config.maxTotalTokens,
            ...(mode === 'decision' ? { selection: { instanceIds: config.instanceIds, context: sample.context, consent: config.consent, fallbackInstanceId: config.fallbackInstanceId } } : { instanceId }),
          });
          run = runSchema.parse(await request('POST', '/v1/runs', body, signal, `benchmark_${randomUUID()}`));
          while (!terminal(run)) {
            await delay(25, undefined, { signal });
            run = runSchema.parse(await request('GET', `/v1/runs/${encodeURIComponent(run.id)}`, undefined, signal));
          }
          const correct = 'text' in sample.expected ? sample.expected.text === run.text : Object.hasOwn(run, 'output') && isDeepStrictEqual(sample.expected.output, run.output);
          outcome = run.status !== 'succeeded' ? 'run_failed' : correct ? 'correct' : 'incorrect';
        } catch (error) {
          if (error instanceof HttpFailure) httpStatus = error.status;
          outcome = !run && httpStatus && httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408 ? 'request_rejected' : 'uncertain';
          if (run && !terminal(run)) {
            try {
              run = runSchema.parse(await request('POST', `/v1/runs/${encodeURIComponent(run.id)}/cancel`, {}, AbortSignal.timeout(5000)));
              cleanup = terminal(run) ? 'terminal' : 'uncertain';
            } catch { cleanup = 'uncertain'; }
          }
          stopped = true;
        }
        trials.push({ mode, sampleId: sample.id, repetition, outcome, latencyMs: performance.now() - started,
          ...(run ? { runId: run.id, sessionId: run.sessionId, instanceId: run.instanceId, revision: run.revision, connectionId: run.connectionId, credentialRevision: run.credentialRevision,
            usage: run.usage, decisionUsage: run.decision?.usage, decisionOutcome: run.decision?.outcome } : {}),
          ...(cleanup ? { cleanup } : {}), ...(httpStatus ? { httpStatus } : {}), cost: costs(config, mode, run),
        });
        if (stopped) break outer;
      }
    }
  }
  const planned = config.samples.length * config.repetitions;
  return { schema: 'ganyx.decision-benchmark/v1' as const, configSha256: createHash('sha256').update(JSON.stringify(config)).digest('hex'),
    complete: !stopped && trials.length === planned * modes.length, currency: config.currency, policyId: policy.id,
    costBasis: 'caller_supplied_token_rates_not_a_bill' as const, trials,
    summary: { direct: summarize(trials.filter(item => item.mode === 'direct'), planned), rules: summarize(trials.filter(item => item.mode === 'rules'), planned),
      decision: summarize(trials.filter(item => item.mode === 'decision'), planned) },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController(), stop = () => controller.abort();
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    const [file, permission, ...rest] = process.argv.slice(2);
    if (!file || permission !== '--allow-model-calls' || rest.length) throw new Error('usage');
    const info = await stat(file);
    if (!info.isFile() || info.size > 1_048_576) throw new Error('invalid_file');
    const report = await runDecisionBenchmark(JSON.parse(await readFile(file, 'utf8')), { token: process.env.GANYX_BENCHMARK_TOKEN ?? '', allowModelCalls: true, signal: controller.signal });
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    if (!report.complete) process.exitCode = 1;
  } catch {
    process.stderr.write('Benchmark did not complete. Usage: npm run benchmark:decisions -- <config.json> --allow-model-calls; provide a token via GANYX_BENCHMARK_TOKEN. Check local configuration, current policy consent and service status; requests that may have incurred charges are not retried automatically.\n');
    process.exitCode = 1;
  } finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
}
