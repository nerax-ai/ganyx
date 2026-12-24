import type { AgentDefinition, Connection, DecisionGuidance } from '@ganyx/contracts';
import type { LanguageMessage } from '@synax-ai/sdk';
import type { ResolvedResource } from './resources';

/** Ephemeral bridge to Cortx's captured native request, never supplied by an API caller or model. */
export interface ExecutionInteraction {
  kind: 'approval' | 'question'; prompt: string; context?: Record<string, unknown>; allowedResponses?: string[];
  answer(response: string): Promise<boolean>;
}
export interface ExecutionRequest {
  ownerId: string;
  runId: string;
  sessionId: string;
  definition: AgentDefinition;
  connection: Connection & { apiKey: string };
  input: unknown;
  history: LanguageMessage[];
  signal: AbortSignal;
  timeoutMs: number;
  maxTotalTokens: number;
  approvalMode?: 'deny' | 'interactive';
  guidance?: DecisionGuidance;
  setInteraction?: (interaction: ExecutionInteraction | null) => void;
  resources?: ResolvedResource[];
  /** Tool-only environment values; never automatically added to model messages. */
  environmentConfiguration?: Record<string, string>;
  environmentNotes?: string;
  /** Host authorization at every resource use and after external I/O. Never supplied by model input. */
  assertResources?: () => void;
}
export interface ExecutionResult { text: string; messages: LanguageMessage[]; usage?: { inputTokens: number; outputTokens: number; estimated?: boolean } }
/** Host-owned execution boundary. Production uses Cortx; fixtures are injected only in tests.
 * Implementations must honor signal and settle only after owned I/O/processes/effects are cleaned.
 * The platform retains Session/concurrency ownership until that settlement; trusted code is not a sandbox.
 */
export interface RunExecutor {
  execute(request: ExecutionRequest, emit: (event: { type: string; [key: string]: unknown }) => void): Promise<ExecutionResult>;
}
