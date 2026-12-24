import { createHash } from 'node:crypto';
import { fetch } from 'undici';
import { JevDecisionClient } from '@synax-ai/core';
import type { FiniteDecisionClient, FiniteDecisionRequest, FiniteDecisionResult } from '@synax-ai/sdk';
import { decisionReasonSchema, type DecisionGuidance } from '@ganyx/contracts';
import { endpointURL, pinTarget, type NetworkPolicy } from './network';
import { ApiError } from './errors';

/** Deployment-owned service, separate from each caller's LLM connection. Replacements implement the Synax finite-choice contract. */
export interface DecisionOptions { apiKey?: string; client?: FiniteDecisionClient; endpoint?: string; model?: string; provider?: string; timeoutMs?: number; minimumConfidence?: number }

export function createDecisionPolicy(options?: DecisionOptions, network: NetworkPolicy = {}) {
  if (!options) return { enabled: false as const };
  const endpoint = new URL(options.endpoint ?? 'https://api.typesafe.ai/v1/systemone');
  if (endpoint.protocol !== 'https:') throw new Error('decision_endpoint_requires_https');
  endpointURL(endpoint.href, network);
  const value = { provider: options.provider ?? 'Jev / Typesafe', endpoint: endpoint.href, model: options.model ?? 'jev-1.13.0',
    timeoutMs: options.timeoutMs ?? 2500, minimumConfidence: options.minimumConfidence ?? 0.8,
    dataNotice: 'Only the explicitly supplied context, viewable redacted descriptions of authorized candidates and model identifiers are sent. Run assistance also sends viewable descriptions of selected tools/Skills and failure types. Input, history, private instructions, tool arguments/results and credentials are not sent automatically.',
    costNotice: 'The decision service incurs separate upstream costs charged to the decision account configured by this deployment; it does not use your model connection credentials and does not promise free service or exact costs.' };
  if (!value.provider.trim() || value.provider.length > 256 || !value.model.trim() || value.model.length > 256 ||
    !Number.isSafeInteger(value.timeoutMs) || value.timeoutMs < 1 || value.timeoutMs > 10_000 ||
    !Number.isFinite(value.minimumConfidence) || value.minimumConfidence < 0 || value.minimumConfidence > 1) throw new Error('invalid_decision_policy');
  if (!options.client && (!options.apiKey?.trim() || options.apiKey.length > 4096 || /[\r\n]/.test(options.apiKey))) throw new Error('invalid_decision_key');
  return { enabled: true as const, id: createHash('sha256').update(JSON.stringify(value)).digest('hex'), ...value };
}

export function requireDecisionConsent(policy: ReturnType<typeof createDecisionPolicy> | undefined, consent: DecisionGuidance['consent']) {
  if (!policy?.enabled) throw new ApiError('decision_disabled', 409, 'Decision service is disabled in this deployment; use explicit invocation');
  if (consent.policyId !== policy.id) throw new ApiError('decision_consent_required', 409, 'Decision service policy changed; review the current policy and consent again to data sharing and costs');
}

/** Validate replacements as well as the native Jev client; no consumer can accept an unbounded or foreign choice. */
function checkedResult(result: FiniteDecisionResult, request: FiniteDecisionRequest, model: string, threshold: number): FiniteDecisionResult {
  const invalid: FiniteDecisionResult = { status: 'unavailable', reason: 'invalid_result' };
  if (!result || typeof result !== 'object') return invalid;
  if (result.status === 'unavailable') {
    const reason = decisionReasonSchema.safeParse(result.reason).data;
    return reason ? { status: 'unavailable', reason } : invalid;
  }
  if (result.status !== 'selected' || result.model !== model || !Number.isFinite(result.confidence) || result.confidence < 0 || result.confidence > 1 ||
    !result.probabilities || typeof result.probabilities !== 'object' || Array.isArray(result.probabilities)) return invalid;
  const ids = new Set(request.candidates.map(item => item.id)), probabilities = Object.entries(result.probabilities);
  if (!ids.has(result.choice) || !probabilities.length || probabilities.some(([id, p]) => !ids.has(id) || typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) ||
    result.probabilities[result.choice] !== Math.max(...probabilities.map(([, p]) => p!)) || Math.abs(probabilities.reduce((sum, [, p]) => sum + p!, 0) - 1) > 0.02 ||
    (result.usage && (!Number.isSafeInteger(result.usage.inputTokens) || result.usage.inputTokens < 0 || !Number.isSafeInteger(result.usage.outputTokens) || result.usage.outputTokens < 0))) return invalid;
  if (result.confidence < threshold) return { status: 'unavailable', reason: 'low_confidence' };
  return { status: 'selected', choice: result.choice, model, confidence: result.confidence, probabilities: Object.fromEntries(probabilities),
    ...(result.usage ? { usage: { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens } } : {}) };
}

/** Bounded transport, cancellation and result validation. Callers still authorize candidates and obtain consent. */
export class DecisionService {
  readonly policy;
  constructor(readonly options?: DecisionOptions, readonly network: NetworkPolicy = {}) { this.policy = createDecisionPolicy(options, network); }
  async decide(request: FiniteDecisionRequest): Promise<FiniteDecisionResult> {
    const policy = this.policy;
    if (!policy.enabled) return { status: 'unavailable', reason: 'disabled' };
    const deadline = new AbortController(), signal = AbortSignal.any([...(request.signal ? [request.signal] : []), deadline.signal]);
    const timer = setTimeout(() => deadline.abort(), Math.min(policy.timeoutMs, request.timeoutMs ?? policy.timeoutMs));
    let onAbort = () => {};
    const interrupted = new Promise<FiniteDecisionResult>(resolve => {
      onAbort = () => resolve({ status: 'unavailable', reason: request.signal?.aborted ? 'cancelled' : 'timeout' });
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    const execute = async (): Promise<FiniteDecisionResult> => {
      signal.throwIfAborted();
      if (this.options!.client) return this.options!.client.decide({ ...request, signal });
      const target = await pinTarget(new URL(policy.endpoint).origin, this.network, undefined, signal);
      try {
        const transport: typeof globalThis.fetch = async (_url, init) => await fetch(policy.endpoint, {
          method: 'POST', redirect: 'error', dispatcher: target.dispatcher, signal,
          headers: init?.headers as Record<string, string>, body: init?.body as string,
        }) as unknown as Response;
        return await new JevDecisionClient({ apiKey: this.options!.apiKey, endpoint: policy.endpoint, model: policy.model, fetch: transport }).decide({ ...request, signal });
      } finally { await target.close(); }
    };
    try {
      const result = await Promise.race([execute(), interrupted]);
      return checkedResult(result, request, policy.model, Math.max(policy.minimumConfidence, request.minimumConfidence ?? 0));
    } catch { return { status: 'unavailable', reason: signal.aborted ? request.signal?.aborted ? 'cancelled' : 'timeout' : 'provider_error' }; }
    finally { clearTimeout(timer); signal.removeEventListener('abort', onAbort); }
  }
}
