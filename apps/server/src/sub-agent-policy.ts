import { AGENT_LIFECYCLE, AGENT_EVENT_OBSERVER, defineContributionBinding, defineCortxPlugin } from '@cortx/sdk';
import { createDefaultToolApprovalPolicy, type CortxRuntime } from '@cortx/runtime';
import type { ExecutionRequest } from './execution';
import { ApiError } from './errors';

export interface SubAgentHost {
  runtime(): CortxRuntime | undefined;
  emit(event: { type: string; [key: string]: unknown }): void;
}
export function createSubAgentPolicy(request: ExecutionRequest, hostPort: SubAgentHost) {
  const admitted = new Set<string>(), active = new Set<string>(), reported = new Set<string>();
  const approval = createDefaultToolApprovalPolicy({ needsApproval: tool => {
    // Only the built-in delegation tool is pre-authorized by this published Agent definition.
    // Resource tools carry native contribution metadata; even one called "agent" must not inherit this grant.
    if (tool?.name === 'agent' && !tool.contribution) return false;
    return tool?.sideEffects !== 'read' && tool?.sideEffects !== 'none';
  } });
  const assertAllowed = () => { request.signal.throwIfAborted(); request.assertResources?.(); };
  const children = async () => {
    assertAllowed();
    const runtime = hostPort.runtime();
    if (!runtime) throw new ApiError('sub_agent_unavailable', 422, 'Sub-agent host is unavailable');
    await Promise.all(runtime.listChildSessions(request.sessionId).filter(value => value.status === 'running')
      .map(value => runtime.waitForChild(request.sessionId, value.toolCallId, request.timeoutMs)));
    assertAllowed();
    const values = runtime.listChildSessions(request.sessionId);
    if (values.some(value => value.status !== 'completed')) throw new ApiError('sub_agent_failed', 422, 'Sub-agent did not complete successfully');
    return values;
  };
  const plugin = defineCortxPlugin({
    manifest: { manifestVersion: 1, id: '@ganyx/sub-agent-policy', name: 'Bounded native delegation', version: '0.0.1', runtime: { main: 'inline' },
      contributes: { [AGENT_LIFECYCLE]: [{ id: 'admission', executable: true }], [AGENT_EVENT_OBSERVER]: [{ id: 'events', executable: true }] } },
    setup(context) {
      context.bind(defineContributionBinding(AGENT_EVENT_OBSERVER, 'events', (_options, host) => ({
        onAgentEvent(event) {
          if (host.scopeKind !== 'foreground-child' && host.scopeKind !== 'background-child') return;
          if (!['text', 'text_delta', 'thinking', 'thinking_delta', 'tool_use', 'tool_result', 'tool_completed', 'user_request', 'user_question'].includes(event.type)) return;
          hostPort.emit({ type: 'child_event', childToolCallId: host.instanceId.slice(request.sessionId.length + 1), parentSessionId: request.sessionId, event });
        },
      })));
      context.bind(defineContributionBinding(AGENT_LIFECYCLE, 'admission', (_options, host) => {
        const child = host.scopeKind === 'foreground-child' || host.scopeKind === 'background-child';
        return {
          beforeModelRequest() { assertAllowed(); return { action: 'allow' as const }; },
          async authorizeToolCall(input) { assertAllowed(); return approval.authorizeToolCall!(input); },
          beforeSubAgent(input) {
            assertAllowed();
            const limits = request.definition.subAgents;
            if (!limits || !child || admitted.has(input.parentToolCallId) || admitted.size >= limits.maxCalls || active.size >= limits.maxConcurrent)
              return { action: 'deny' as const, reason: 'sub_agent_limit: delegation is disabled or its Run limits are reached' };
            if (!input.prompt.trim() || Buffer.byteLength(input.prompt) > 16_000 || typeof input.description !== 'string' || input.description.length > 256)
              return { action: 'deny' as const, reason: 'invalid_sub_agent_input: prompt or description exceeds its bounds' };
            admitted.add(input.parentToolCallId); active.add(input.parentToolCallId);
            host.defer(() => { active.delete(input.parentToolCallId); });
            return { action: 'allow' as const };
          },
          async beforeStop() {
            assertAllowed();
            if (child) return { action: 'stop' as const };
            const results = (await children()).filter(value => value.isBackground && !reported.has(value.toolCallId));
            if (!results.length) return { action: 'stop' as const };
            for (const value of results) reported.add(value.toolCallId);
            return { action: 'continue' as const, message: 'The background sub-agents have completed. Summarize their results; do not claim unfinished work succeeded.\n' +
              JSON.stringify(results.map(value => ({ toolCallId: value.toolCallId, description: value.description, output: value.output.slice(0, 8000) }))) };
          },
        };
      }));
    },
  });
  return { plugin, async assertComplete() {
    if ((await children()).some(value => value.isBackground && !reported.has(value.toolCallId)))
      throw new ApiError('sub_agent_results_incomplete', 422, 'The synthesis round limit was reached; unsynthesized sub-agent results cannot be marked successful');
  } };
}
