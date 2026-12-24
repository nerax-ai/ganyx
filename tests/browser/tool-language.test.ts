import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ToolParameters, ToolEventDetails } from '../../apps/web/src/tool-parameters';
import { chinese } from '../../apps/web/src/i18n';

test('tool review defaults to English while preserving upstream Unicode values', () => {
  const upstream = chinese['shell.platformOverview'];
  const html = renderToStaticMarkup(createElement(ToolParameters, { input: { message: upstream }, tool: { name: 'tool', inputSchema: {}, sideEffects: 'write' } as never }));
  assert.ok(html.includes(upstream));
  assert.ok(html.includes('Undeclared field'));
  assert.ok(html.includes('Review raw JSON parameters'));
  const event = renderToStaticMarkup(createElement(ToolEventDetails, { name: 'tool', event: { sequence: 1, type: 'tool_result', data: { result: upstream } } }));
  assert.ok(event.includes('Result'));
  assert.ok(event.includes(upstream));
});

test('tool review renders the saved user locale and preserves the original input', async () => {
  const { LanguageProvider } = await import('../../apps/web/src/language');
  const originalWindow = globalThis.window;
  const values = new Map<string, string>([['ganyx.locale.test-user', 'zh-CN']]);
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: { getItem: (key: string) => values.get(key) ?? null } } });
  try {
    const upstream = chinese['shell.platformOverview'];
    const tool = { name: 'tool', inputSchema: {}, sideEffects: 'write' } as never;
    const html = renderToStaticMarkup(createElement(LanguageProvider, { userId: 'test-user', children: createElement(ToolParameters, { input: { message: upstream }, tool }) }));
    assert.ok(html.includes(chinese['tool.undeclaredField']));
    assert.ok(html.includes(chinese['tool.reviewJson']));
    assert.ok(html.includes(upstream));
  } finally {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: originalWindow });
  }
});
