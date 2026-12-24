import { AGENT_TOOL, defineCortxPlugin, defineContributionBinding } from '@cortx/sdk';
import { z } from 'zod';
import type { RunArtifactService } from './artifacts';
import { createRunArtifactSchema } from '@ganyx/contracts';
import { projectArchive, projectSchema } from './project-archive';
import { ApiError } from './errors';

const input = createRunArtifactSchema.omit({ contentBase64: true }).extend({ content: z.string().min(1).max(2 * 1024 * 1024) }).strict();

/** Opt-in native tool, using the same resource selection, ACL, lifecycle and write approvals as other tools. */
export function createArtifactExtension(artifacts: RunArtifactService) {
  return defineCortxPlugin({
    manifest: { manifestVersion: 1, id: '@ganyx-artifacts/storage', name: 'Run artifacts', version: '0.1.0', runtime: { main: 'inline' },
      contributes: { [AGENT_TOOL]: [
        { id: 'save_artifact', executable: true, description: 'Save a private text artifact for this Run' },
        { id: 'save_project', executable: true, description: 'Save a private multi-file project ZIP for this Run' },
      ] } },
    setup(context) {
      context.bind(defineContributionBinding(AGENT_TOOL, 'save_project', (_settings, host) => ({
        name: 'save_project', sideEffects: 'write',
        description: 'Save one private project ZIP after user approval. Provide 2-64 text files, up to 512 KiB total. Use safe relative paths, no hidden files or secrets. Does not execute any code.',
        inputSchema: projectSchema,
        async execute(raw, ctx) {
          ctx.signal?.throwIfAborted();
          if (!host.sessionId) throw new ApiError('invalid_project', 422, 'No active session');
          const scope = artifacts.runs.executionScope(host.sessionId);
          artifacts.runs.assertArtifactInput(scope.runId, ctx.toolCallId, 'save_project', raw);
          const archive = projectArchive(raw, scope.scrub);
          const output = await artifacts.create(host.sessionId, archive, `tool:${ctx.toolCallId}`, () => ctx.signal?.throwIfAborted());
          return { success: true, output };
        },
      })));
      context.bind(defineContributionBinding(AGENT_TOOL, 'save_artifact', (_settings, host) => ({
        name: 'save_artifact', description: 'Save a private UTF-8 report/file for this Run. Requires write approval. Returns artifact metadata, not a public URL.', sideEffects: 'write',
        inputSchema: { type: 'object', properties: { name: { type: 'string', maxLength: 200 }, mediaType: { type: 'string', description: 'MIME type without parameters, e.g. text/markdown' }, content: { type: 'string', maxLength: 2 * 1024 * 1024 } }, required: ['name', 'mediaType', 'content'], additionalProperties: false },
        async execute(raw, ctx) {
          ctx.signal?.throwIfAborted();
          const value = input.safeParse(raw);
          if (!value.success || !host.sessionId) throw new ApiError('invalid_artifact', 422, 'Invalid artifact name, type or content');
          artifacts.runs.assertArtifactInput(artifacts.runs.executionScope(host.sessionId).runId, ctx.toolCallId, 'save_artifact', raw);
          const output = await artifacts.create(host.sessionId, { name: value.data.name, mediaType: value.data.mediaType,
            contentBase64: Buffer.from(value.data.content).toString('base64') }, `tool:${ctx.toolCallId}`, () => ctx.signal?.throwIfAborted());
          return { success: true, output };
        },
      })));
    },
  });
}
