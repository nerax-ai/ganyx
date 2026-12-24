import { selectionQuestion } from './locales/zh-CN.guidance';
import { createHash } from 'node:crypto';
import { assertHistory, application } from './applications';
import { notFound } from './errors';
import type { FiniteDecisionRequest } from '@synax-ai/sdk';
import { createRunSchema, type CreateRun, type DecisionTrace, type Run } from '@ganyx/contracts';
import type { AuthContext, AuthService } from './auth';
import { assertTokenAgent } from './auth';
import type { AgentService } from './agents';
import type { InstanceService } from './instances';
import { RunService, runRequestHash } from './runs';
import { ApiError } from './errors';
import { compileSchema } from './validation';
import { requireDecisionConsent, type DecisionService } from './decision';
import { createSecretRedactor } from './redaction';

type Candidate = ReturnType<InstanceService['resolve']>;
const binding = (value: Candidate) => JSON.stringify([value.instance.id, value.instance.revision, value.connection.id, value.connection.credentialRevision, value.connection.model]);
const cancelled = () => new ApiError('request_cancelled', 409, 'Automatic selection was cancelled; no Run was created');

/** The only pre-Run orchestration: bounded optional selection, then the existing RunService. No second execution ledger or loop. */
export class InvocationService {
  readonly #pending = new Map<AbortController, { owner: string; done: Promise<Run> }>();
  readonly #keys = new Map<string, { hash: string; done: Promise<Run> }>();
  #closed = false;
  constructor(readonly runs: RunService, readonly instances: InstanceService, readonly agents: AgentService, readonly auth: AuthService,
    readonly decisions: DecisionService) {}
  get policy() { return this.decisions.policy; }
  #current(auth: AuthContext) {
    const current = this.auth.resolve(auth.token, auth.method);
    if (current.grant && !current.grant.scopes.includes('runs:write')) throw new ApiError('token_scope_denied', 403, 'Application token does not permit starting runs');
    return current;
  }
  #authorize(auth: AuthContext, run: Run, user?: string) {
    assertHistory(this.#current(auth).grant,run,user);
    return run;
  }
  #guidance(auth: AuthContext, agentId: string, input: CreateRun) {
    if (input.guidance && ((auth.grant && !auth.grant.scopes.includes('agents:read')) || !this.agents.allows(auth.user.id, agentId, 'view')))
      throw new ApiError('decision_metadata_denied', 403, 'Run assistance requires Agent view permission and an application token with agents:read');
  }

  async invoke(auth: AuthContext, raw: Partial<CreateRun> & { input: unknown }, key?: string, signal?: AbortSignal): Promise<Run> {
    if (this.#closed) throw new ApiError('shutting_down', 503, 'The service is shutting down');
    auth = this.#current(auth);
    const input = createRunSchema.parse(raw), owner = auth.user.id;
    const appId = auth.grant?.applicationId;
    if (key !== undefined && !/^[A-Za-z0-9._:-]{1,128}$/.test(key)) throw new ApiError('invalid_idempotency_key',400,'Invalid idempotency key');
    if (appId) {
      if (!input.instanceId || !application(this.runs.db,owner,appId).instanceIds.includes(input.instanceId)) throw notFound();
      // Internal namespace is not a valid client key. Rotation does not change it.
      if (key) key = '@'+createHash('sha256').update(JSON.stringify([appId,input.externalUserId,key])).digest('hex');
    } else if (input.externalUserId || input.externalSessionId) {
      throw new ApiError('application_required',403,'External identities require credentials bound to an application');
    }
    const existing = this.runs.findIdempotent(owner, input, key);
    if (existing) return this.#authorize(auth, existing, input.externalUserId);
    const cacheKey = key ? `${owner}:${key}` : undefined, hash = runRequestHash(input);
    const pending = cacheKey ? this.#keys.get(cacheKey) : undefined;
    if (pending) {
      if (pending.hash !== hash) throw new ApiError('idempotency_conflict', 409, 'This idempotency key was used for another request');
      return this.#authorize(auth, await pending.done, input.externalUserId);
    }
    if (input.guidance) {
      requireDecisionConsent(this.policy, input.guidance.consent);
      if (auth.grant && !auth.grant.scopes.includes('agents:read')) throw new ApiError('decision_metadata_denied', 403, 'Run assistance requires the application token agents:read scope');
    }
    if (!input.selection) {
      const agentId = input.instanceId ? this.instances.get(owner, input.instanceId).agentId : this.agents.resolveReference(owner, input.agent!);
      assertTokenAgent(auth, agentId);
      this.#guidance(auth, agentId, input);
      return this.runs.create(owner, input, key, auth.grant?.id, undefined, appId);
    }
    if (this.#pending.size >= 64 || [...this.#pending.values()].filter(item => item.owner === owner).length >= 4) throw new ApiError('decision_limit', 429, 'Automatic selection concurrency limit reached');
    const controller = new AbortController();
    const abort = () => controller.abort(cancelled());
    if (signal?.aborted) throw cancelled();
    signal?.addEventListener('abort', abort, { once: true });
    const done = Promise.resolve().then(() => this.#select(auth, input, key, controller.signal)).finally(() => {
      signal?.removeEventListener('abort', abort);
      this.#pending.delete(controller);
      if (cacheKey) this.#keys.delete(cacheKey);
    });
    this.#pending.set(controller, { owner, done });
    if (cacheKey) this.#keys.set(cacheKey, { hash, done });
    return done;
  }

  async #select(auth: AuthContext, input: CreateRun, key: string | undefined, signal: AbortSignal): Promise<Run> {
    const policy = this.policy, selection = input.selection!;
    signal.throwIfAborted();
    if (!policy.enabled) throw new ApiError('decision_disabled', 409, 'Automatic selection is disabled in this deployment; specify an Agent or instance');
    if (selection.consent.policyId !== policy.id) throw new ApiError('decision_consent_required', 409, 'Decision service policy changed; review the current policy and consent again to data sharing and costs');
    const candidates: Candidate[] = [];
    for (const id of selection.instanceIds) {
      try {
        const value = this.instances.resolve(auth.user.id, id);
        assertTokenAgent(auth, value.instance.agentId);
        this.#guidance(auth, value.instance.agentId, input);
        if (compileSchema(value.revision.definition.inputSchema)(input.input)) candidates.push(value);
      } catch (error) { if (!(error instanceof ApiError)) throw error; }
    }
    if (!candidates.length) throw new ApiError('no_decision_candidates', 422, 'No authorized candidate instances are compatible with the input and model capabilities');
    if (selection.fallbackInstanceId && !candidates.some(value => value.instance.id === selection.fallbackInstanceId)) throw new ApiError('invalid_decision_fallback', 422, 'The explicit fallback instance is currently unavailable');
    const started = Date.now();
    const scrub = createSecretRedactor(candidates.map(value => this.runs.connections.resolve(auth.user.id, value.connection.id, value.connection.credentialRevision).apiKey));
    const request: FiniteDecisionRequest = { question: selectionQuestion, state: { context: scrub(selection.context) },
      candidates: candidates.map(value => ({ id: value.instance.id, description: scrub(JSON.stringify({
        ...((!auth.grant || auth.grant.scopes.includes('agents:read')) && this.agents.allows(auth.user.id, value.instance.agentId, 'view')
          ? { description: value.revision.description } : {}), model: value.connection.model, capabilities: value.connection.capabilities,
      })) })), signal, timeoutMs: Math.min(policy.timeoutMs, input.timeoutMs), minimumConfidence: policy.minimumConfidence };
    if (Buffer.byteLength(JSON.stringify(request)) > 48_000) throw new ApiError('decision_context_too_large', 422, 'Decision context and candidate descriptions are too large; reduce the candidates or context');
    const result = await this.decisions.decide(request);
    signal.throwIfAborted();
    auth = this.#current(auth);
    const reason = result.status === 'unavailable' ? result.reason : undefined;
    const choice = result.status === 'selected' ? result.choice : selection.fallbackInstanceId ?? '';
    if (reason === 'cancelled') throw cancelled();
    if (!choice) throw new ApiError('decision_unavailable', 422, `Automatic selection unavailable (${reason}); no Run was created and no model was switched automatically`);
    const original = candidates.find(value => value.instance.id === choice)!;
    // No await between this check and Run admission: a changed binding cannot silently change the payer or revision.
    const current = this.instances.resolve(auth.user.id, choice);
    assertTokenAgent(auth, current.instance.agentId);
    this.#guidance(auth, current.instance.agentId, input);
    if (binding(current) !== binding(original)) throw new ApiError('decision_candidate_changed', 409, 'Instance or model credentials changed during selection; start again');
    const decision: DecisionTrace = { policyId: policy.id, provider: policy.provider, endpoint: policy.endpoint, model: policy.model,
      candidateInstanceIds: candidates.map(value => value.instance.id), selectedInstanceId: choice, outcome: reason ? 'fallback' : 'selected',
      ...(reason ? { reason } : {}), ...(result.status === 'selected' ? { confidence: result.confidence, ...(result.usage ? { usage: result.usage } : {}) } : {}), durationMs: Date.now() - started };
    return this.runs.create(auth.user.id, { ...input, selection: undefined, instanceId: choice }, key, auth.grant?.id, { request: input, decision });
  }

  async close() {
    this.#closed = true;
    for (const controller of this.#pending.keys()) controller.abort(cancelled());
    await Promise.allSettled([...this.#pending.values()].map(value => value.done));
  }
}
