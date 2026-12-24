import { readFile, stat, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { endpointURL } from './network';
import type { PlatformOptions } from './platform';
import { createDecisionPolicy } from './decision';
import { validateMcpReadTools } from './plugin-runtime';
import { validateTrustedPluginDigests } from './plugin-trust';
import { loadExtensionModule } from './extension-module';
import { workerOptionsSchema } from './workers';

/** Secrets are file-mounted by the operator, never generated implicitly at startup. */
export async function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const port = Number(env.GANYX_PORT ?? 3090), host = env.GANYX_HOST ?? '127.0.0.1';
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid_GANYX_PORT');
  const publicOrigin = env.GANYX_PUBLIC_ORIGIN;
  if (!publicOrigin || new URL(publicOrigin).origin !== publicOrigin) throw new Error('GANYX_PUBLIC_ORIGIN_required');
  if (!publicOrigin.startsWith('https:') && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(publicOrigin).hostname)) throw new Error('public_origin_requires_https');
  if (!env.GANYX_MASTER_KEY_FILE) throw new Error('GANYX_MASTER_KEY_FILE_required');
  const keyPath = resolve(env.GANYX_MASTER_KEY_FILE), metadata = await stat(keyPath);
  if (!metadata.isFile() || metadata.size !== 32 || (process.platform !== 'win32' && (metadata.mode & 0o077) !== 0)) throw new Error('master_key_requires_32_bytes_and_private_permissions');
  const masterKey = new Uint8Array(await readFile(keyPath));
  const dataRoot = resolve(env.GANYX_DATA_DIR ?? 'data');
  await mkdir(dataRoot, { recursive: true, mode: 0o700 });
  const dataStat = await stat(dataRoot);
  if (!dataStat.isDirectory() || (process.platform !== 'win32' && (dataStat.mode & 0o077) !== 0)) throw new Error('data_directory_requires_private_permissions');
  const allowedPrivateOrigins = (env.GANYX_ALLOWED_PRIVATE_ORIGINS ?? '').split(',').filter(Boolean);
  for (const origin of allowedPrivateOrigins) if (!['https:', 'http:'].includes(new URL(origin).protocol) || new URL(origin).origin !== origin) throw new Error('invalid_private_origin_policy');
  let mcpReadTools;
  try { mcpReadTools = validateMcpReadTools(JSON.parse(env.GANYX_MCP_READ_TOOLS ?? '{}'), { allowedPrivateOrigins }); }
  catch { throw new Error('invalid_GANYX_MCP_READ_TOOLS'); }
  let trustedPluginDigests;
  try { trustedPluginDigests = validateTrustedPluginDigests(env.GANYX_TRUSTED_PLUGIN_DIGESTS ? env.GANYX_TRUSTED_PLUGIN_DIGESTS.split(',').map(value => value.trim()) : []); }
  catch { throw new Error('invalid_GANYX_TRUSTED_PLUGIN_DIGESTS'); }
  const positive = (key: string, fallback: number, maximum: number) => {
    const value = Number(env[key] ?? fallback);
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new Error(`invalid_${key}`);
    return value;
  };
  if (env.GANYX_REGISTRATION_ENABLED && !['true', 'false'].includes(env.GANYX_REGISTRATION_ENABLED)) throw new Error('invalid_GANYX_REGISTRATION_ENABLED');
  if (env.GANYX_DECISION_ENABLED && !['true', 'false'].includes(env.GANYX_DECISION_ENABLED)) throw new Error('invalid_GANYX_DECISION_ENABLED');
  let decision: PlatformOptions['decision'];
  if (env.GANYX_DECISION_ENABLED === 'true') {
    if (!env.GANYX_DECISION_KEY_FILE) throw new Error('GANYX_DECISION_KEY_FILE_required');
    const decisionPath = resolve(env.GANYX_DECISION_KEY_FILE), decisionStat = await stat(decisionPath);
    if (decisionStat.ino === metadata.ino && decisionStat.dev === metadata.dev) throw new Error('decision_key_requires_separate_file');
    if (!decisionStat.isFile() || decisionStat.size < 1 || decisionStat.size > 4096 || (process.platform !== 'win32' && (decisionStat.mode & 0o077) !== 0)) throw new Error('decision_key_requires_private_file');
    decision = { apiKey: (await readFile(decisionPath, 'utf8')).trim(), endpoint: env.GANYX_DECISION_ENDPOINT, model: env.GANYX_DECISION_MODEL,
      provider: env.GANYX_DECISION_PROVIDER, timeoutMs: positive('GANYX_DECISION_TIMEOUT_MS', 2500, 10_000) };
    createDecisionPolicy(decision, { allowedPrivateOrigins });
  }
  const extensionModule = env.GANYX_EXTENSION_MODULE;
  const extensions = extensionModule ? await loadExtensionModule(extensionModule) : undefined;
  let workers: PlatformOptions['workers'];
  if (env.GANYX_WORKER_CONFIG_FILE) {
    try {
      const path = resolve(env.GANYX_WORKER_CONFIG_FILE), info = await stat(path);
      if (!info.isFile() || info.size > 1_000_000 || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) throw new Error();
      workers = workerOptionsSchema.parse(JSON.parse(await readFile(path, 'utf8')));
    } catch { throw new Error('invalid_GANYX_WORKER_CONFIG_FILE'); }
  }
  let models:PlatformOptions['models']={mode:'embedded',file:resolve(dataRoot,'synax-models.bin')};
  const remote=env.GANYX_SYNAX_URL;
  if(remote){
    endpointURL(remote,{allowedPrivateOrigins});
    models={mode:'remote',url:remote,tokens:{
      admin:await readTextSecret(env.GANYX_SYNAX_ADMIN_TOKEN_FILE),
      inference:await readTextSecret(env.GANYX_SYNAX_INFERENCE_TOKEN_FILE),
    }};
  }else if(env.GANYX_SYNAX_ADMIN_TOKEN_FILE||env.GANYX_SYNAX_INFERENCE_TOKEN_FILE)throw new Error('GANYX_SYNAX_URL_required');
  const platform: PlatformOptions = { databasePath: resolve(dataRoot, 'ganyx.sqlite'), workspaceRoot: resolve(dataRoot, 'workspaces'), masterKey, publicOrigin,
    registrationEnabled: env.GANYX_REGISTRATION_ENABLED === 'true', network: { allowedPrivateOrigins }, mcpReadTools, trustedPluginDigests, decision, models,
    extensions: extensions?.plugins, extensionAssets: extensions?.assets, workers, limits: {
      maxConcurrent: positive('GANYX_MAX_CONCURRENT', 64, 1024), maxConcurrentPerUser: positive('GANYX_MAX_CONCURRENT_PER_USER', 4, 128), dailyTokens: positive('GANYX_DAILY_TOKENS', 1_000_000, 1_000_000_000),
    } };
  return { host, port, platform, extensionModule };
}

export async function readTextSecret(path:string|undefined){
  if(!path)throw Error('token_file_required');
  const file=resolve(path),info=await stat(file);
  if(!info.isFile()||info.size>1024||(process.platform!=='win32'&&(info.mode&0o077)!==0))throw Error('invalid_private_token_file');
  const token=(await readFile(file,'utf8')).replace(/\r?\n$/,'');
  if(!/^[!-~]{32,512}$/.test(token))throw Error('invalid_private_token_file');
  return token;
}
