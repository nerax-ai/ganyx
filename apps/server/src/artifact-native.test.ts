import { chineseSamples } from './locales/zh-CN.samples';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { unzipSync } from 'fflate';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createPlatform } from './platform';
import { defineExtensionResource } from './resource-authoring';

test('selectable artifact tool uses the real native approval policy and retains approved output only', { timeout: 10_000 }, async () => {
  const html = `<!doctype html><title>${chineseSamples.today}</title><script>const KEY="daily-todos";const q="?key=todo";if(e.key==="Enter")add();</script>`;
  let truncate = false, project = false;
  const bundle = { name: 'todo', files: [{ path: 'index.html', content: html }, { path: 'src/app.js', content: '// ' + 'a'.repeat(900) + '\nconst KEY="daily-todos";' }] };
  let requests = 0, maxTokens = 0;
  const upstream = createServer((req, res) => { void (async () => {
    requests++;
    let raw = ''; for await (const part of req) raw += part;
    const body = JSON.parse(raw), tool = body.messages.find((item: { role: string }) => item.role === 'tool');
    const toolName = project ? 'save_project' : 'save_artifact';
    assert.equal(body.tools.length, 1);
    assert.ok(body.tools.some((entry: { function?: { name: string }; name?: string }) => (entry.function?.name ?? entry.name) === toolName));
    if (truncate) {
      maxTokens = body.max_tokens;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of [
        { type: 'message_start', message: { id: 'partial', model: 'fixture', usage: { input_tokens: 100 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'save', name: 'save_artifact' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"name":"index.html","content":"<html>' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 8192 } },
        { type: 'message_stop' },
      ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
      return;
    }
    const delta = tool ? { content: 'report complete' } : { tool_calls: [{ index: 0, id: 'save-report', type: 'function', function: {
      name: toolName, arguments: JSON.stringify(project ? bundle : { name: 'index.html', mediaType: 'text/html', content: html }),
    } }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: 'artifact', model: 'fixture', choices: [{ delta, finish_reason: null }] })}\n\n`);
    res.end(`data: ${JSON.stringify({ id: 'artifact', model: 'fixture', choices: [{ delta: {}, finish_reason: tool ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`);
  })().catch(error => res.destroy(error)); }).listen(0, '127.0.0.1');
  await once(upstream, 'listening'); const address = upstream.address(); assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`, root = await mkdtemp(join(tmpdir(), 'ganyx-artifact-native-'));
  const p = createPlatform({ databasePath: ':memory:', masterKey: new Uint8Array(32).fill(19), publicOrigin: 'http://localhost', workspaceRoot: root, network: { allowedPrivateOrigins: [origin] } });
  try {
    const user = await p.identity.createUser('reports', 'artifact-test-password');
    const extension = p.extensions.list().find(item => item.pluginId === '@ganyx-artifacts/storage'); assert.ok(extension, 'platform must offer an ordinary selectable artifact extension');
    const resource = await p.resources.create(user.id, { name: 'reports', spec: defineExtensionResource({ pluginId: extension.pluginId, version: extension.version, contributions: [{ use: `${extension.pluginId}/save_artifact` }] }) });
    await p.resources.publish(user.id, resource.id, 'private');
    const agent = p.agents.create(user.id, { name: 'reports', description: '', definition: { instructions: 'Use save_artifact.', inputSchema: { type: 'string' }, resources: [{ id: resource.id, revision: 1 }], capabilities: ['tools'] } });
    p.agents.publish(user.id, agent.id, 'private');
    const connection = p.connections.create(user.id, { name: 'model', baseURL: origin + '/v1', protocol: 'openai-chat', model: 'fixture', apiKey: 'synthetic-native-artifact-key', capabilities: ['tools'] });
    const instance = p.instances.create(user.id, { name: 'default', agentId: agent.id, connectionId: connection.id });
    for (const decision of ['deny', 'no', 'yes']) {
      const run = p.runs.create(user.id, { instanceId: instance.id, input: 'report', approvalMode: decision === 'deny' ? 'deny' : 'interactive', timeoutMs: 5000 });
      if (decision !== 'deny') {
        let pending;
        for (let n = 0; n < 300 && !pending; n++) { pending = p.runs.get(user.id, run.id).interaction; if (!pending) await delay(5); }
        assert.ok(pending); assert.equal(pending.kind, 'approval');
        assert.equal(pending.context?.artifactCallId, 'save-report');
        assert.deepEqual(await p.artifacts.list(user.id, run.id), []);
        await p.runs.answerInteraction(user.id, run.id, { requestId: pending.requestId, response: decision });
      }
      const done = await p.runs.wait(user.id, run.id, 6000), artifacts = await p.artifacts.list(user.id, run.id);
      assert.ok(!['queued', 'running'].includes(done.status));
      assert.equal(artifacts.length, decision === 'yes' ? 1 : 0);
      if (decision === 'yes') {
        assert.equal(done.status, 'succeeded', JSON.stringify(done));
        const record = await p.artifacts.get(user.id, run.id, artifacts[0]!.artifactId);
        assert.equal(Buffer.from(record.contentBase64, 'base64').toString(), html);
        assert.ok(p.runs.events(user.id, run.id).some(event => event.type === 'artifact_created'));
      }
    }
    project = true;
    const zipResource = await p.resources.create(user.id, { name: 'projects', spec: defineExtensionResource({ pluginId: extension.pluginId, version: extension.version, contributions: [{ use: `${extension.pluginId}/save_project` }] }) });
    await p.resources.publish(user.id, zipResource.id, 'private');
    const builder = p.agents.create(user.id, { name: 'builder', description: '', definition: { instructions: 'Export a project.', inputSchema: { type: 'string' }, resources: [{ id: zipResource.id, revision: 1 }], capabilities: ['tools'] } });
    p.agents.publish(user.id, builder.id, 'private');
    const builderInstance = p.instances.create(user.id, { name: 'builder', agentId: builder.id, connectionId: connection.id });
    for (const response of ['no', 'yes']) {
      const run = p.runs.create(user.id, { instanceId: builderInstance.id, input: 'todo', approvalMode: 'interactive', timeoutMs: 5000 });
      let approval;
      for (let n = 0; n < 300 && !approval; n++) { approval = p.runs.get(user.id, run.id).interaction; if (!approval) await delay(5); }
      assert.equal(approval?.kind, 'approval');
      assert.equal(approval?.context?.toolName, 'save_project');
      assert.equal(approval?.context?.artifactCallId, 'save-report');
      assert.equal(approval.context.inputPreview?.length, 800);
      const changed = structuredClone(bundle);
      changed.files[1]!.content += 'changed after preview';
      assert.throws(() => p.runs.assertArtifactInput(run.id, 'save-report', 'save_project', changed), { code: 'artifact_input_changed' });
      assert.throws(() => p.runs.assertArtifactInput(run.id, 'other', 'save_project', bundle), { code: 'artifact_input_changed' });
      assert.deepEqual(await p.artifacts.list(user.id, run.id), []);
      await p.runs.answerInteraction(user.id, run.id, { requestId: approval!.requestId, response });
      const done = await p.runs.wait(user.id, run.id, 6000);
      const files = await p.artifacts.list(user.id, run.id);
      assert.equal(files.length, response === 'yes' ? 1 : 0);
      if (response === 'yes') {
        assert.equal(done.text, 'report complete');
        assert.equal(files[0]!.name, 'todo.zip');
        const record = await p.artifacts.get(user.id, run.id, files[0]!.artifactId);
        const zip = unzipSync(Buffer.from(record.contentBase64, 'base64'));
        for (const file of bundle.files) assert.equal(Buffer.from(zip['todo/' + file.path]!).toString(), file.content);
      }
    }
    project = false;
    truncate = true;
    p.connections.update(user.id, connection.id, { protocol: 'anthropic', baseURL: origin, apiKey: 'synthetic-changed-key' });
    const before = requests;
    const interrupted = p.runs.create(user.id, { instanceId: instance.id, input: 'partial', maxTotalTokens: 16384, approvalMode: 'interactive', timeoutMs: 1500 });
    const failed = await p.runs.wait(user.id, interrupted.id, 3000);
    assert.equal(failed.error?.code, 'model_output_truncated');
    assert.equal(requests - before, 1);
    assert.equal(maxTokens, 8192);
    assert.deepEqual(await p.artifacts.list(user.id, interrupted.id), []);
    assert.ok(!p.runs.events(user.id, interrupted.id).some(e => e.type === 'interaction_requested'));
  } finally {
    await p.close(); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve())); await rm(root, { recursive: true, force: true });
  }
});
