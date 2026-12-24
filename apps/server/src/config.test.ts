import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, chmod, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig } from './config';

test('deployment configuration requires an external private key, private data directory and explicit network/registration policy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-config-'));
  const key = join(root, 'key');
  const env = { GANYX_PORT: '3090', GANYX_PUBLIC_ORIGIN: 'http://127.0.0.1:3090', GANYX_DATA_DIR: join(root, 'data'), GANYX_MASTER_KEY_FILE: key };
  try {
    await assert.rejects(loadConfig({ ...env, GANYX_MASTER_KEY_FILE: undefined }), /MASTER_KEY_FILE_required/);
    await writeFile(key, new Uint8Array(32).fill(7), { mode: 0o600 });
    const config = await loadConfig(env);
    assert.equal(config.platform.registrationEnabled, false);
    assert.equal(config.platform.masterKey.length, 32);
    assert.deepEqual(config.platform.network?.allowedPrivateOrigins, []);
    assert.deepEqual(config.platform.mcpReadTools, {});
    assert.deepEqual(config.platform.trustedPluginDigests, []);
    assert.deepEqual((await loadConfig({ ...env, GANYX_TRUSTED_PLUGIN_DIGESTS: `${'a'.repeat(64)},${'b'.repeat(64)}` })).platform.trustedPluginDigests, ['a'.repeat(64), 'b'.repeat(64)]);
    for (const digests of ['*', 'not-a-digest', `${'a'.repeat(64)},`, `${'a'.repeat(64)},${'a'.repeat(64)}`])
      await assert.rejects(loadConfig({ ...env, GANYX_TRUSTED_PLUGIN_DIGESTS: digests }), /invalid_GANYX_TRUSTED_PLUGIN_DIGESTS/);
    const mcpPolicy = { 'https://ops.example/mcp': ['status'] };
    assert.deepEqual((await loadConfig({ ...env, GANYX_MCP_READ_TOOLS: JSON.stringify(mcpPolicy) })).platform.mcpReadTools, mcpPolicy);
    for (const policy of ['not-json', '[]', '{"https://ops.example/mcp":["status","status"]}', '{"http://private.example/mcp":["status"]}'])
      await assert.rejects(loadConfig({ ...env, GANYX_MCP_READ_TOOLS: policy }), /invalid_GANYX_MCP_READ_TOOLS/);
    assert.equal((await loadConfig({ ...env, GANYX_REGISTRATION_ENABLED: 'true', GANYX_ALLOWED_PRIVATE_ORIGINS: 'http://192.168.0.10:8000' })).platform.registrationEnabled, true);
    await assert.rejects(loadConfig({ ...env, GANYX_ALLOWED_PRIVATE_ORIGINS: 'http://192.168.0.10:8000/v1' }), /invalid_private_origin_policy/);
    await assert.rejects(loadConfig({ ...env, GANYX_PUBLIC_ORIGIN: 'http://public.example' }), /requires_https/);
    await assert.rejects(loadConfig({ ...env, GANYX_MAX_CONCURRENT: '-1' }), /invalid_GANYX_MAX_CONCURRENT/);
    await assert.rejects(loadConfig({ ...env, GANYX_REGISTRATION_ENABLED: 'yes' }), /invalid_GANYX_REGISTRATION_ENABLED/);
    if (process.platform !== 'win32') {
      await chmod(key, 0o644);
      await assert.rejects(loadConfig(env), /private_permissions/);
      await chmod(key, 0o600);
      await chmod(env.GANYX_DATA_DIR, 0o755);
      await assert.rejects(loadConfig(env), /data_directory_requires_private_permissions/);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('decision integration is disabled by default and requires its own private key file when enabled', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-decision-config-'));
  const master = join(root, 'master'), decisionKey = join(root, 'decision-key');
  const env = { GANYX_PUBLIC_ORIGIN: 'http://localhost:3090', GANYX_DATA_DIR: join(root, 'data'), GANYX_MASTER_KEY_FILE: master };
  try {
    await writeFile(master, new Uint8Array(32).fill(2), { mode: 0o600 });
    assert.equal((await loadConfig(env)).platform.decision, undefined);
    await assert.rejects(loadConfig({ ...env, GANYX_DECISION_ENABLED: 'yes' }), /invalid_GANYX_DECISION_ENABLED/);
    await assert.rejects(loadConfig({ ...env, GANYX_DECISION_ENABLED: 'true' }), /GANYX_DECISION_KEY_FILE_required/);
    await assert.rejects(loadConfig({ ...env, GANYX_DECISION_ENABLED: 'true', GANYX_DECISION_KEY_FILE: master }), /separate/);
    await writeFile(decisionKey, 'synthetic-decision-credential\n', { mode: 0o600 });
    const enabled = { ...env, GANYX_DECISION_ENABLED: 'true', GANYX_DECISION_KEY_FILE: decisionKey };
    assert.equal((await loadConfig(enabled)).platform.decision?.apiKey, 'synthetic-decision-credential');
    await assert.rejects(loadConfig({ ...enabled, GANYX_DECISION_ENDPOINT: 'http://decision.example/api' }), /decision_endpoint_requires_https/);
    await assert.rejects(loadConfig({ ...enabled, GANYX_DECISION_TIMEOUT_MS: '30000' }), /invalid_GANYX_DECISION_TIMEOUT_MS/);
    if (process.platform !== 'win32') {
      await chmod(decisionKey, 0o644);
      await assert.rejects(loadConfig(enabled), /decision_key_requires_private/);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('only a deployment environment can load a local native Extension module, with no implicit user-code discovery', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-extension-config-'));
  const master = join(root, 'master'), module = join(root, 'extensions.mjs');
  const env = { GANYX_PUBLIC_ORIGIN: 'http://localhost:3090', GANYX_DATA_DIR: join(root, 'data'), GANYX_MASTER_KEY_FILE: master };
  try {
    await writeFile(master, new Uint8Array(32).fill(2), { mode: 0o600 });
    await writeFile(module, `export default [{manifest:{manifestVersion:1,id:'@example/configured',name:'Configured',version:'1.0.0',runtime:{main:'inline'}},setup(){throw Error('setup must not run during config');}}];`);
    assert.equal((await loadConfig(env)).platform.extensions, undefined);
    const config = await loadConfig({ ...env, GANYX_EXTENSION_MODULE: module });
    assert.equal(config.platform.extensions?.[0]?.manifest.id, '@example/configured');
    assert.equal((await loadConfig({ ...env, GANYX_EXTENSION_MODULE: module })).platform.extensions?.[0]?.setup, config.platform.extensions?.[0]?.setup);
    await writeFile(module, `export default [{manifest:{manifestVersion:1,id:'@example/configured',name:'Configured',version:'2.0.0',runtime:{main:'inline'}},setup(){throw Error('setup must not run during config');}}];`);
    assert.equal((await loadConfig({ ...env, GANYX_EXTENSION_MODULE: module })).platform.extensions?.[0]?.manifest.version, '2.0.0', 'changed entry code must not silently reuse the old ESM cache');
    await assert.rejects(loadConfig({ ...env, GANYX_EXTENSION_MODULE: 'https://example.com/untrusted.mjs' }), /extension_module|EXTENSION_MODULE/);
    await writeFile(join(root, 'invalid.mjs'), 'export default "not native definitions";');
    await assert.rejects(loadConfig({ ...env, GANYX_EXTENSION_MODULE: join(root, 'invalid.mjs') }), /extension_module|EXTENSION_MODULE/);
    await writeFile(module, `throw Error('synthetic-native-secret');`);
    await assert.rejects(loadConfig({ ...env, GANYX_EXTENSION_MODULE: module }), error => error instanceof Error && error.message === 'invalid_GANYX_EXTENSION_MODULE' && error.cause === undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('local deployment modules can explicitly review native Web assets relative to the module, without running setup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-web-asset-config-'));
  const master = join(root, 'master'), module = join(root, 'extensions.mjs');
  try {
    await writeFile(master, new Uint8Array(32).fill(2), { mode: 0o600 });
    await writeFile(module, `export default [{manifest:{manifestVersion:1,id:'@example/ui',name:'UI',version:'1.0.0',runtime:{main:'inline'},contributes:{'web.extension':[{id:'web',executable:true}]}},setup(){throw Error('not run');}}];
export const webAssets = [{pluginId:'@example/ui',version:'1.0.0',reference:'@example/ui/web',root:'assets',files:[{id:'main',file:'entry.js',mediaType:'text/javascript',sha256:'${'a'.repeat(64)}'}]}];`);
    const env = { GANYX_PUBLIC_ORIGIN: 'http://localhost:3090', GANYX_DATA_DIR: join(root, 'data'), GANYX_MASTER_KEY_FILE: master, GANYX_EXTENSION_MODULE: module };
    assert.equal((await loadConfig(env)).platform.extensionAssets?.[0]?.root, join(await realpath(root), 'assets'));
    await writeFile(module, 'export default []; export const webAssets = "not a review";');
    await assert.rejects(loadConfig(env), /invalid_GANYX_EXTENSION_MODULE/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Worker deployment is opt-in and its tokens come from a bounded private file, never from a user resource', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ganyx-worker-config-')), master = join(root, 'master'), file = join(root, 'workers.json');
  const env = { GANYX_PUBLIC_ORIGIN: 'http://localhost:3090', GANYX_DATA_DIR: join(root, 'data'), GANYX_MASTER_KEY_FILE: master };
  const workers = { actions: [{ id: 'status', description: 'Approved read', sideEffects: 'read', inputSchema: { type: 'object' }, outputSchema: { type: 'object' } }],
    workers: [{ id: 'trusted', token: 'synthetic-worker-configuration-token-32-characters', actions: ['status'], capacity: 1 }] };
  try {
    await writeFile(master, new Uint8Array(32).fill(2), { mode: 0o600 });
    assert.equal((await loadConfig(env)).platform.workers, undefined);
    await writeFile(file, JSON.stringify(workers), { mode: 0o600 });
    assert.equal((await loadConfig({ ...env, GANYX_WORKER_CONFIG_FILE: file })).platform.workers?.workers[0]?.id, 'trusted');
    await writeFile(file, '{"token":"synthetic-secret-invalid-json');
    await assert.rejects(loadConfig({ ...env, GANYX_WORKER_CONFIG_FILE: file }), error => error instanceof Error && error.message === 'invalid_GANYX_WORKER_CONFIG_FILE' && error.cause === undefined);
    await writeFile(file, JSON.stringify(workers));
    if (process.platform !== 'win32') {
      await chmod(file, 0o644);
      await assert.rejects(loadConfig({ ...env, GANYX_WORKER_CONFIG_FILE: file }), /invalid_GANYX_WORKER_CONFIG_FILE/);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
