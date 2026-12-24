import { createHash } from 'node:crypto';
import { AGENT_TOOL, defineCortxPlugin, defineContributionBinding } from '@cortx/sdk';
import type { WorkerService } from './workers';

/** Each approved action is a normal selectable native contribution, with the usual resource ACL/approval. */
export function createWorkerExtension(workers: WorkerService) {
  const actions = workers.actions();
  return defineCortxPlugin({
    manifest: { manifestVersion: 1, id: '@ganyx-worker/actions', name: 'Trusted Worker actions',
      version: `0.1.0-h${createHash('sha256').update(JSON.stringify(actions)).digest('hex').slice(0, 20)}`, runtime: { main: 'inline' },
      contributes: { [AGENT_TOOL]: actions.map(action => ({ id: action.id, executable: true, description: action.description })) } },
    setup(context) {
      for (const action of actions) context.bind(defineContributionBinding(AGENT_TOOL, action.id, (_options, host) => ({
        name: action.id, description: action.description, sideEffects: action.sideEffects, inputSchema: structuredClone(action.inputSchema),
        async execute(input, ctx) {
          if (!host.sessionId) throw new Error('worker_session_required');
          const output = await workers.dispatch(host.sessionId, `${host.instanceId}:${ctx.toolCallId}`, action.id, input, { signal: ctx.signal });
          return { success: true, output };
        },
      })));
    },
  });
}
