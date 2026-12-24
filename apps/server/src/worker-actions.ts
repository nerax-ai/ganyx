import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProcessHandler, type ProcessHandlerOptions } from './worker-process';
import { startActionRuntimeServices } from './action-runtime-services';
import { startActionDockerScope } from './action-docker';
import { isIP } from 'node:net';
import { WorkerCleanupError, type WorkerHandlers } from './worker-client';
import { createSecretRedactor } from './redaction';

/** Deployment-reviewed workflow only; the model supplies JSON input, never code, credentials or source policy. */
export function createActionsHandler(options: Omit<ProcessHandlerOptions, 'file' | 'args'> & {
  runtimeFile: string; engineFile: string; bundleRoot: string; workflowFile: string;
  sourcePolicyFile?: string; cacheDirectory: string; namespace: string;
  docker?: { socketPath: string; executable: string; runtimeServiceHost: string };
}): WorkerHandlers[string] {
  options = { ...options, env: { ...options.env }, docker: options.docker && { ...options.docker } };
  if ([options.runtimeFile, options.engineFile, options.bundleRoot, options.cacheDirectory, ...(options.sourcePolicyFile ? [options.sourcePolicyFile] : [])].some(value => !isAbsolute(value) || value.includes('\0')) ||
    isAbsolute(options.workflowFile) || options.workflowFile.includes('\0') || options.workflowFile.split(/[\\/]/).some(part => !part || part === '.' || part === '..') ||
    (options.docker && ([options.docker.socketPath, options.docker.executable].some(value => !isAbsolute(value) || value.includes('\0')) ||
      isIP(options.docker.runtimeServiceHost) !== 4 || ['0.0.0.0', '255.255.255.255'].includes(options.docker.runtimeServiceHost)))) throw new Error('invalid_action_handler_options');
  const runner = fileURLToPath(new URL('../../../deploy/legacy-actions-runner.mjs', import.meta.url));
  return async (input, context) => {
    const service = await startActionRuntimeServices({ cacheDirectory: options.cacheDirectory, namespace: options.namespace, context, hostname: options.docker?.runtimeServiceHost });
    let docker: Awaited<ReturnType<typeof startActionDockerScope>> | undefined;
    try {
      if (options.docker) docker = await startActionDockerScope({ ...options.docker, toolPath: options.env?.PATH ?? '/usr/bin:/bin' });
      const handler = createProcessHandler({ ...options, file: options.runtimeFile,
        args: [runner, options.engineFile, options.bundleRoot, options.workflowFile, ...(options.sourcePolicyFile ? [options.sourcePolicyFile] : [])],
        env: { ...options.env, ...service.environment, ...docker?.environment, GANYX_ACTIONS_DOCKER_ENABLED: docker ? '1' : '0' },
        async cleanupResources(cwd) {
          let failed = false;
          for (const cleanup of [() => docker?.close(), () => options.cleanupResources?.(cwd)]) {
            try { await cleanup(); } catch { failed = true; }
          }
          if (failed) throw new WorkerCleanupError();
        } });
      return createSecretRedactor([service.environment.ACTIONS_RUNTIME_TOKEN])(await handler(input, context));
    } finally {
      let failed = false;
      for (const cleanup of [() => docker?.close(), () => service.close()]) { try { await cleanup(); } catch { failed = true; } }
      if (failed) throw new WorkerCleanupError();
    }
  };
}
