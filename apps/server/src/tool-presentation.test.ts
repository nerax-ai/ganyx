import { chineseSamples } from './locales/zh-CN.samples';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defineCodeTool } from './resource-authoring';
import { ExtensionCatalog } from './extensions';
import { createKubernetesExtensions } from './extensions/kubernetes';
import { createPlatform } from './platform';
import { runSchema } from '@ganyx/contracts';

test('tool author metadata is optional, bounded, cloned and distinct from contribution configuration', () => {
  const presentation = { title: chineseSamples.toolTitle, description: chineseSamples.toolDescription, warning: chineseSamples.toolWarning };
  const inputSchema = { type: 'object', properties: { replicas: { type: 'integer', title: chineseSamples.replicasTitle } } };
  const plugin = defineCodeTool({ pluginId: '@example/presentation', version: '1.0.0', name: 'scale', sideEffects: 'write',
    presentation, inputSchema, description: 'Scale a workload', async execute() { return { success: true, output: 'ok' }; } });
  presentation.title = 'changed'; inputSchema.properties.replicas.title = 'changed';
  const catalog = new ExtensionCatalog([plugin]);
  const contribution = catalog.list()[0]!.contributions[0]!;
  assert.equal(contribution.tool?.presentation?.title, chineseSamples.toolTitle);
  assert.equal((contribution.tool?.inputSchema.properties as typeof inputSchema.properties).replicas.title, chineseSamples.replicasTitle);
  assert.equal(contribution.schema, undefined, 'tool input is not the contribution configuration');
  contribution.tool!.presentation!.title = 'caller mutation';
  assert.equal(catalog.list()[0]!.contributions[0]!.tool?.presentation?.title, chineseSamples.toolTitle);
  assert.throws(() => defineCodeTool({ pluginId: '@example/bad', version: '1.0.0', name: 'bad', description: '', inputSchema: { type: 'object' },
    presentation: { title: 'x'.repeat(161) }, async execute() { return { success: true, output: '' }; } }), /160/);
});

test('Run freezes the selected tool version without connection data; catalog updates do not relabel history', async () => {
  const plugin = (version: string, title: string) => defineCodeTool({ pluginId: '@example/history', version, name: 'inspect', description: 'Inspect', sideEffects: 'read',
    presentation: { title }, inputSchema: { type: 'object', properties: {} }, async execute() { return { success: true, output: '' }; } });
  const p = createPlatform({ databasePath: ':memory:', publicOrigin: 'https://ganyx.example', masterKey: new Uint8Array(32).fill(6),
    extensions: [plugin('1.0.0', chineseSamples.oldAction)], executor: { async execute() { return { text: 'ok', messages: [] }; } } });
  try {
    const owner = await p.identity.createUser('tool-history', 'tool-history-password');
    const resource = await p.resources.create(owner.id, { name: 'inspect', spec: { kind: 'extension', pluginId: '@example/history', version: '1.0.0', contributions: [{ use: '@example/history/inspect' }] } });
    await p.resources.publish(owner.id, resource.id, 'private');
    const agent = p.agents.create(owner.id, { name: 'inspect', description: '', definition: { instructions: 'Inspect', inputSchema: { type: 'string' }, capabilities: ['tools'], resources: [{ id: resource.id, revision: 1 }] } });
    p.agents.publish(owner.id, agent.id, 'private');
    const connection = p.connections.create(owner.id, { name: 'model', protocol: 'openai-chat', model: 'fixture', baseURL: 'https://model.example/v1', apiKey: 'synthetic-hidden-model-key', capabilities: ['tools'] });
    const instance = p.instances.create(owner.id, { name: 'test', agentId: agent.id, connectionId: connection.id });
    const run = p.runs.create(owner.id, { instanceId: instance.id, input: 'test' });
    await p.runs.wait(owner.id, run.id);
    p.extensions.install([plugin('2.0.0', chineseSamples.newAction)]);
    assert.equal(p.runs.get(owner.id, run.id).toolDescriptors?.[0]?.presentation?.title, chineseSamples.oldAction);
    assert.equal(p.runs.get(owner.id, run.id).toolDescriptors?.[0]?.version, '1.0.0');
    assert.equal(p.extensions.list().find(item => item.version === '2.0.0')?.contributions[0]?.tool?.presentation?.title, chineseSamples.newAction);
    assert.ok(!JSON.stringify(run.toolDescriptors).includes('synthetic-hidden-model-key'));
    const { toolDescriptors: _unused, ...legacy } = run;
    assert.equal(runSchema.parse(legacy).toolDescriptors, undefined, 'old snapshots remain readable');
    const large = { ...run.toolDescriptors![0]!, inputSchema: { description: 'x'.repeat(28_000) } };
    assert.equal(runSchema.shape.toolDescriptors.safeParse(Array(5).fill(large)).success, false);
  } finally { await p.close(); }
});

test('every K8s operation ships its own human instructions and parameter labels', () => {
  const tools = new ExtensionCatalog(createKubernetesExtensions()).list();
  assert.equal(tools.length, 14);
  for (const entry of tools) {
    const tool = entry.contributions[0]!.tool!;
    assert.ok(tool.presentation?.title && tool.presentation.description);
    assert.equal(entry.version, '0.3.0', 'metadata updates do not replace immutable old versions');
    for (const field of Object.values(tool.inputSchema.properties as Record<string, { title?: string; description?: string }>))
      assert.ok(field.title && field.description, `${tool.name} parameter lacks help`);
    if (tool.sideEffects === 'write' || tool.sideEffects === 'destructive') assert.ok(tool.presentation.warning);
  }
});
