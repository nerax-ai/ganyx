import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Form, Loading, Pager, ErrorNotice } from '../../apps/web/src/ui';

test('shared controls default to English and retain an upstream error message', () => {
  const html = renderToStaticMarkup(createElement(Form, { submit: async () => {}, children: 'content' }));
  assert.match(html, />Save</);
  assert.match(renderToStaticMarkup(createElement(Loading, { retry() {} })), /Loading/);
  assert.match(renderToStaticMarkup(createElement(Pager, { onNext() {}, onReset() {} })), /Load next page/);
  assert.match(renderToStaticMarkup(createElement(ErrorNotice, { error: new Error('upstream error') })), /upstream error/);
});

test('local errors translate while upstream error messages remain unchanged', async () => {
  const { LocalizedError } = await import('../../apps/web/src/i18n');
  const { LanguageProvider } = await import('../../apps/web/src/language');
  const { chinese } = await import('../../apps/web/src/i18n');
  const { result } = await import('../../apps/web/src/api');
  const original = globalThis.window;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: { getItem: () => 'zh-CN' } } });
  try {
    const render = (error: unknown) => renderToStaticMarkup(createElement(LanguageProvider, { userId: 'a', children: createElement(ErrorNotice, { error }) }));
    assert.ok(render(new LocalizedError('error.eventLimit')).includes(chinese['error.eventLimit']));
    assert.ok(render(new Error('upstream')).includes('upstream'));
    let fallback: unknown;
    try { result({ response: new Response('', { status: 500 }) }); } catch (error) { fallback = error; }
    assert.ok(render(fallback).includes('500'));
    assert.ok(render(fallback).includes(chinese['error.http'].replace('{status}', '500')));
    let upstream: unknown;
    try { result({ response: new Response('', { status: 403 }), error: { error: { code: 'denied', message: 'upstream' } } }); } catch (error) { upstream = error; }
    assert.ok(render(upstream).includes('upstream'));
  } finally { Object.defineProperty(globalThis, 'window', { configurable: true, value: original }); }
});

test('markup actions default to English and keep raw HTML intact', async () => {
  const { MarkdownMessage } = await import('../../apps/web/src/markdown-message');
  const html = renderToStaticMarkup(createElement(MarkdownMessage, { children: '<html><body>original</body></html>', replyStatus: 'succeeded' }));
  assert.ok(html.includes('Download HTML'));
  assert.ok(html.includes('&lt;html&gt;&lt;body&gt;original'));
});

test('session and history controls use the selected locale without changing user data', async () => {
  const { ActivityList } = await import('../../apps/web/src/activity');
  const { default: HistoryPage } = await import('../../apps/web/src/history');
  const { SessionContext } = await import('../../apps/web/src/session');
  const { LanguageProvider } = await import('../../apps/web/src/language');
  const { chinese } = await import('../../apps/web/src/i18n');
  const original = globalThis.window;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: { getItem: () => 'zh-CN' } } });
  try {
    const wrap = (child: React.ReactNode) => renderToStaticMarkup(createElement(LanguageProvider, { userId: 'a', children: createElement(SessionContext.Provider, { value: { api: {} as never, user: {} as never }, children: child }) }));
    assert.ok(wrap(createElement(ActivityList, { query: new URLSearchParams(), instances: [], version: 0 })).includes(chinese['activity.status']));
    assert.ok(wrap(createElement(HistoryPage)).includes(chinese['history.title']));
  } finally { Object.defineProperty(globalThis, 'window', { configurable: true, value: original }); }
});
