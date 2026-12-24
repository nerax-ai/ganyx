import assert from 'node:assert/strict';
import { test } from 'node:test';
import { english, chinese, translate, resolveLocale, readLocale, writeLocale, formatNumber } from '../../apps/web/src/i18n';

test('packs have matching keys and placeholders and fall back to English', () => {
  assert.deepEqual(Object.keys(chinese).sort(), Object.keys(english).sort());
  for (const key of Object.keys(english) as (keyof typeof english)[]) {
    const placeholders = (value: string) => [...value.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
    assert.deepEqual(placeholders(chinese[key]), placeholders(english[key]), key);
  }
  assert.equal(resolveLocale('unsupported'), 'en');
  assert.equal(translate('unsupported', 'language.label'), english['language.label']);
  assert.equal(translate('zh-CN', 'missing-key'), 'Message unavailable');
  assert.equal(translate('zh-CN', 'missing', {}, { missing: 'Fallback {count}' }), 'Fallback {count}');
  assert.equal(translate('en', 'evidence.input', { count: 42 }), 'Input 42');
  assert.equal(formatNumber('en', 1234), '1,234');
});

test('preferences are isolated by user and storage failures default to English', () => {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
  writeLocale(storage, 'user-a', 'zh-CN');
  assert.equal(readLocale(storage, 'user-a'), 'zh-CN');
  assert.equal(readLocale(storage, 'user-b'), 'en');
  assert.equal(readLocale({ getItem: () => { throw new Error('unavailable'); } }, 'user-a'), 'en');
  writeLocale({ setItem: () => { throw new Error('unavailable'); } }, 'user-a', 'en');
});

test('inherited keys are not messages', () => {
  assert.equal(translate('en', 'toString'), english['message.unavailable']);
});
