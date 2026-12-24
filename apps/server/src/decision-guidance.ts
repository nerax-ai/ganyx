import { advice, adviceLabel, guidanceQuestion } from './locales/zh-CN.guidance';
import type { AgentLifecycleContribution } from '@cortx/sdk';
import type { ExecutionRequest, RunExecutor } from './execution';
import { DecisionService, requireDecisionConsent } from './decision';
import { ApiError } from './errors';

type Candidate = { id: string; description?: string };

/** One optional per-Run policy, composed through native lifecycle contributions, not a planner or Loop. */
export class RunDecisionGuide {
  readonly #options;
  readonly #helpers = new Set<string>();
  #decisions = 0;
  #tools?: Promise<Set<string>>;
  #pendingAdvice: 'initial' | 'tool_error' | 'fatal_error' | undefined;
  #advice?: string;
  constructor(readonly request: ExecutionRequest, readonly service: DecisionService, readonly emit: Parameters<RunExecutor['execute']>[1], readonly scrub: <T>(value: T) => T) {
    this.#options = request.guidance!;
    requireDecisionConsent(service.policy, this.#options.consent);
    this.#pendingAdvice = this.#options.advice ? 'initial' : undefined;
    if (request.definition.subAgents) this.#helpers.add('agent');
  }
  enableSkills() { this.#helpers.add('skill'); }
  #assert() { this.request.signal.throwIfAborted(); this.request.assertResources?.(); }
  #unavailable(stage: string, reason: string) {
    this.#assert();
    this.emit({ type: 'decision_guidance', stage, outcome: 'fallback', reason, fallback: this.#options.fallback, policyId: this.#options.consent.policyId });
    if (this.#options.fallback === 'fail') throw new ApiError('decision_guidance_unavailable', 422, `Run assistance unavailable (${reason}); tools were not expanded and the model was not switched automatically`);
  }
  async #choose(stage: string, candidates: Candidate[]) {
    this.#assert();
    if (++this.#decisions > 12) { this.#unavailable(stage, 'decision_limit'); return; }
    if (candidates.length > 128) { this.#unavailable(stage, 'candidate_limit'); return; }
    const request = { question: guidanceQuestion,
      state: { context: this.scrub(this.#options.context), stage },
      candidates: candidates.map((item, index) => ({ id: String(index), description: this.scrub(JSON.stringify(item)).slice(0, 512) })), signal: this.request.signal };
    if (Buffer.byteLength(JSON.stringify(request)) > 48_000) { this.#unavailable(stage, 'context_limit'); return; }
    const started = Date.now(), result = await this.service.decide(request);
    this.#assert();
    if (result.status === 'unavailable') { this.#unavailable(stage, result.reason); return; }
    this.emit(this.scrub({ type: 'decision_guidance', stage, outcome: 'selected', policyId: this.#options.consent.policyId,
      provider: this.service.policy.enabled ? this.service.policy.provider : '', model: result.model,
      selected: candidates[Number(result.choice)]!.id, confidence: result.confidence, usage: result.usage, durationMs: Date.now() - started }));
    return result;
  }
  async #shortlist(stage: 'tools' | 'skills', candidates: Candidate[], limit?: number) {
    this.#assert();
    if (limit === undefined || candidates.length <= limit) return candidates.map(item => item.id);
    const result = await this.#choose(stage, candidates);
    if (!result) return candidates.map(item => item.id);
    const ids = Object.entries(result.probabilities).filter(([, p]) => p! > 0)
      .sort(([a, p], [b, q]) => q! - p! || (a === result.choice ? -1 : b === result.choice ? 1 : Number(a) - Number(b)))
      .slice(0, limit).map(([index]) => candidates[Number(index)]!.id);
    this.emit(this.scrub({ type: 'decision_guidance', stage, outcome: 'shortlist', selected: ids, candidateCount: candidates.length }));
    return ids;
  }
  async skills(candidates: Candidate[]) {
    const explicit = typeof this.request.input === 'string' ? /^\/([^\s]+)/.exec(this.request.input.trim())?.[1] : undefined;
    if (explicit && candidates.some(item => item.id === explicit) && this.#options.maxSkills !== undefined) {
      const rest = this.#options.maxSkills > 1 ? await this.#shortlist('skills', candidates.filter(item => item.id !== explicit), this.#options.maxSkills - 1) : [];
      this.emit(this.scrub({ type: 'decision_guidance', stage: 'skills', outcome: 'explicit', selected: [explicit, ...rest] }));
      return [explicit, ...rest];
    }
    return this.#shortlist('skills', candidates, this.#options.maxSkills);
  }
  async #suggest() {
    if (!this.#pendingAdvice) return;
    const stage = this.#pendingAdvice;
    this.#pendingAdvice = undefined;
    const choices = Object.entries(advice).filter(([id]) => (id !== 'delegate' || this.request.definition.subAgents) && (id !== 'recover' || stage !== 'initial'));
    const result = await this.#choose(stage, choices.map(([id, description]) => ({ id, description })));
    this.#advice = result ? advice[choices[Number(result.choice)]![0] as keyof typeof advice] : undefined;
  }
  readonly tools: AgentLifecycleContribution = {
    beforeModelRequest: async ({ tools }) => {
      this.#assert();
      if (this.#options.maxTools === undefined) return {};
      this.#tools ??= this.#shortlist('tools', tools.filter(tool => !this.#helpers.has(tool.name)).map(tool => ({ id: tool.name, description: tool.description })), this.#options.maxTools).then(ids => new Set(ids));
      const selected = await this.#tools;
      return { action: 'rewriteTools', tools: tools.filter(tool => this.#helpers.has(tool.name) || selected.has(tool.name)) };
    },
    authorizeToolCall: async ({ toolCall }) => {
      this.#assert();
      if (this.#options.maxTools === undefined || this.#helpers.has(toolCall.toolName)) return {};
      return this.#tools && (await this.#tools).has(toolCall.toolName) ? {} : { action: 'deny', reason: 'This tool is not in the decision-reduced set for this run' };
    },
  };
  readonly advice: AgentLifecycleContribution = {
    beforeModelRequest: async ({ messages }) => {
      this.#assert(); await this.#suggest();
      return this.#advice ? { action: 'rewriteMessages', messages: [...messages, { role: 'system', content: [{ type: 'text', text: `${adviceLabel}${this.#advice}` }] }] } : {};
    },
    afterToolExecute: ({ result, outcome }) => {
      if (this.#options.advice && (outcome === 'error' || outcome === 'timeout')) this.#pendingAdvice = 'tool_error';
      return { result };
    },
    recoverError: async () => {
      if (this.#options.advice && !this.request.signal.aborted) { this.#pendingAdvice = 'fatal_error'; await this.#suggest(); }
      return { action: 'decline' };
    },
  };
}
