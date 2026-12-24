import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBoundRedactor, createSecretRedactor, createTextStreamRedactor } from './redaction';

test('Gitea token authorization protects the bare credential and split stream echoes, not just the complete header', () => {
  for (const scheme of ['token', 'Token', 'TOKEN']) {
    const scrub = createSecretRedactor([`${scheme} synthetic-gitea-key`]);
    assert.deepEqual(scrub({ diagnostic: 'echo:synthetic-gitea-key', full: `${scheme} synthetic-gitea-key` }), { diagnostic: 'echo:[REDACTED]', full: '[REDACTED]' });
    const stream = createTextStreamRedactor([`${scheme} synthetic-gitea-key`]);
    assert.equal(stream.write('echo:synthetic-') + stream.write('gitea-') + stream.write('key!') + stream.flush(), 'echo:[REDACTED]!');
  }
});

test('known secrets redact values once without changing structural keys or corrupting redaction markers', () => {
  const scrub = createSecretRedactor(['a', 'E', 'REDACTED', 'synthetic-token', 'Bearer synthetic-token', '.*']);
  assert.deepEqual(scrub({ answer: ['aE', 'REDACTED', 'echo:synthetic-token', 'echo:.*'], authorization: 'Bearer synthetic-token', inputTokens: 10 }),
    { answer: ['[REDACTED][REDACTED]', '[REDACTED]', 'echo:[REDACTED]', 'echo:[REDACTED]'], authorization: '[REDACTED]', inputTokens: 10 });
});

test('stream redaction preserves safe chunks and masks secrets across arbitrary chunk boundaries', () => {
  const keys = ['synthetic-key', 'abab', 'abcdef', 'abc', '.*', 'E'];
  for (const input of ['before synthetic-key after', 'ababab', 'abcdef abc ab', 'echo:.* E', 'safe ordinary text']) {
    const expected = createSecretRedactor(keys)(input);
    for (let cut = 0; cut <= input.length; cut++) {
      const stream = createTextStreamRedactor(keys);
      assert.equal(stream.write(input.slice(0, cut)) + stream.write(input.slice(cut)) + stream.flush(), expected);
    }
    const stream = createTextStreamRedactor(keys);
    assert.equal([...input].map(char => stream.write(char)).join('') + stream.flush(), expected);
  }
  assert.equal(createTextStreamRedactor(['synthetic-key']).write('ordinary response'), 'ordinary response', 'safe text does not wait for the whole response');
});

test('business data keeps arbitrary keys and code; diagnostics still mask suspicious values', () => {
  const source = 'const KEY="hidden";if(e.key==="Enter")save(); const u="?key=todo";';
  const payload = { key: 'item-id', text: source, nested: [{ key: 'field', content: 'echo:bound-value' }] };
  const business = createBoundRedactor(['bound-value']);
  assert.deepEqual(business(payload), { ...payload, nested: [{ key: 'field', content: 'echo:[REDACTED]' }] });
  assert.equal(payload.nested[0]!.content, 'echo:bound-value');
  const diagnostic = createSecretRedactor(['bound-value']);
  assert.equal(diagnostic(payload).key, '[REDACTED]');
  for (const sensitive of ['?key=hidden', 'apiKey=hidden', 'password=hidden', 'Bearer hidden', 'bound-value', 'sk-abcdefghi']) {
    assert.doesNotMatch(diagnostic(sensitive), /hidden|bound-value|sk-abcdefghi/);
  }
  const tool = createBoundRedactor([], 'tool');
  assert.deepEqual(tool({ key: source, nested: { accessToken: 'value' }, source: 'inline', value: 'value' }),
    { key: source, nested: { accessToken: '[REDACTED]' }, source: 'inline', value: '[REDACTED]' });
});

test('code and bound secrets survive arbitrary stream boundaries with the same masking as history', () => {
  const secrets = ['bound-value'];
  for (const code of [
    'const KEY="daily-tasks";\nconst old=localStorage.getItem(KEY);if(e.key==="Enter")save();',
    "let KEY='app.v1';sessionStorage.setItem(KEY, value);if(event.key=='Escape')cancel();",
    'const KEY="bound-value";localStorage.getItem(KEY);',
    '<input data-key="row"><a href="?key=demo">item</a>',
    'const KEY="hidden";',
    'if(e.key==="bound-value")save();',
  ]) {
    const expected = code.replaceAll('bound-value', '[REDACTED]');
    for (let cut = 0; cut <= code.length; cut++) {
      const stream = createTextStreamRedactor(secrets);
      assert.equal(stream.write(code.slice(0, cut)) + stream.write(code.slice(cut)) + stream.flush(), expected, 'split ' + cut);
    }
    const stream = createTextStreamRedactor(secrets);
    assert.equal([...code].map(char => stream.write(char)).join('') + stream.flush(), expected);
  }
});
