import assert from 'node:assert/strict';
import { test } from 'node:test';
import { artifactReview, parameterFields, parameterValueLabel, findToolDescriptor, parseToolInput } from '../../apps/web/src/tool-presentation';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ToolParameters, ToolSummary, ToolParameterHelp, ToolEventDetails } from '../../apps/web/src/tool-parameters';

test('friendly fields preserve actual values, unknown fields and omission instead of inventing defaults', () => {
  const schema = { properties: { replicas: { title: 'Replicas', default: 3 }, paused: { title: 'Paused' }, missing: { title: 'Omitted parameter', default: 'not actual' } } };
  const raw = { replicas: 0, paused: false, unknown: { nested: ['<script>', null, ''] } };
  const fields = parameterFields(raw, schema);
  assert.deepEqual(fields.map(field => [field.name, field.label, field.value]), [['replicas', 'Replicas', 0], ['paused', 'Paused', false], ['unknown', 'unknown', raw.unknown]]);
  assert.equal(fields[2]!.declared, false);
  assert.deepEqual(raw, { replicas: 0, paused: false, unknown: { nested: ['<script>', null, ''] } });
  assert.equal(parameterValueLabel(false, { oneOf: [{ const: false, title: 'Resume' }, { const: true, title: 'Pause' }] }), 'Resume');
  assert.equal(parameterValueLabel(0, { oneOf: [{ const: 0, title: 'Stop' }] }), 'Stop');
});

test('structured UI escapes plugin text and values, preserves nested values and keeps raw JSON inspectable', () => {
  const tool = { name: 'example', sideEffects: 'write' as const, presentation: { title: '<script>bad</script>', warning: '<img src="https://evil.invalid">' },
    inputSchema: { properties: { paused: { title: 'Publishing status', description: 'Set publishing behavior', oneOf: [{ const: false, title: 'Resume publishing' }] },
      details: { properties: { inner: { title: 'Inner parameter' } } }, missing: { title: 'Hidden default', default: 99 } }, required: ['paused'] } };
  const input = { paused: false, count: 0, details: { inner: '', unknown: [null, '<script>'] } };
  const html = renderToStaticMarkup(createElement(ToolParameters, { tool, input }));
  for (const text of ['Publishing status', 'Resume publishing', 'false', 'count', '>0<', 'Inner parameter', 'Empty string', 'Undeclared field', 'Review raw JSON']) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /Hidden default|<script|<img/);
  assert.match(renderToStaticMarkup(createElement(ToolSummary, { tool })), /&lt;script&gt;/);
  assert.doesNotMatch(renderToStaticMarkup(createElement(ToolSummary, { tool })), /<script|<img/);
  assert.match(renderToStaticMarkup(createElement(ToolParameterHelp, { tool })), /Required/);
  assert.match(renderToStaticMarkup(createElement(ToolParameters, { tool, input: '{partial' })), /not complete JSON/);
  assert.match(renderToStaticMarkup(createElement(ToolParameters, { input: JSON.stringify(input) })), /false/);
});

test('only exact unique Run metadata is used; partial and invalid JSON stays raw', () => {
  const descriptor = { name: 'scale', pluginId: '@example/ops', version: '1.0.0', use: '@example/ops/scale', inputSchema: {}, sideEffects: 'write' as const };
  assert.equal(findToolDescriptor([descriptor], 'scale'), descriptor);
  assert.equal(findToolDescriptor([descriptor, { ...descriptor, version: '2.0.0' }], 'scale'), undefined);
  assert.equal(findToolDescriptor(undefined, 'scale'), undefined);
  assert.deepEqual(parseToolInput('{"replicas":0,"paused":false}'), { ok: true, value: { replicas: 0, paused: false } });
  for (const raw of ['{"replicas":0…', '{bad', '']) assert.equal(parseToolInput(raw).ok, false);
});

test('native tool_result uses result, including denied operations, without requiring the raw event disclosure', () => {
  for (const [result, isError] of [['actual-native-result', false], ['was not approved', true]] as const) {
    const html = renderToStaticMarkup(createElement(ToolEventDetails, { name: 'tool', event: { sequence: 1, type: 'tool_result', data: { result, isError } } }));
    assert.match(html, new RegExp(`<pre>${result}</pre>`));
    assert.match(html, isError ? /Failed or denied/ : /Result/);
  }
});

test('artifact approvals match only the unique pinned call, not the nearest tool or a partial preview', () => {
  const input = { name: 'todo', files: [{ path: 'a', content: 'x'.repeat(1000) }, { path: 'b', content: 'tail' }] };
  const json = JSON.stringify(input);
  const context = { toolName: 'save_project', artifactCallId: 'a', inputPreview: json.slice(0, 800) };
  const event = (toolCallId: string, body: unknown = json) => ({
    type: 'tool_use', data: { toolCall: { toolName: 'save_project', toolCallId, input: body } },
  });
  const calls = [event('a'), event('b', { ...input, name: 'other' })];
  assert.deepEqual(artifactReview(calls, context), { kind: 'project', input, truncated: true });
  assert.equal(artifactReview([], context), undefined);
  assert.equal(artifactReview([...calls, event('a')], context), undefined);
  assert.equal(artifactReview([event('a', json.slice(0, 800))], context), undefined);
  assert.equal(artifactReview(calls, { ...context, artifactCallId: undefined }), undefined);
  assert.equal(artifactReview(calls, { ...context, inputPreview: '{}' }), undefined);
  assert.equal(artifactReview(calls, { ...context, toolName: 'save_artifact' }), undefined);
});
