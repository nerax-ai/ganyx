import assert from 'node:assert/strict';
import { test } from 'node:test';
import { translate, chinese } from '../../apps/web/src/i18n';

test('artifact and environment messages have complete translations and preserve inserted names', () => {
  const name = chinese['shell.platformOverview'];
  assert.equal(translate('en', 'artifact.deleteDescription', { name }), `Permanently delete ${name}. This cannot be undone. Other runs and recorded tool results are not changed.`);
  assert.ok(translate('zh-CN', 'artifact.deleteDescription', { name }).includes(name));
  assert.equal(translate('en', 'environment.new'), 'New environment');
});

test('approval labels translate without altering a supplied tool name', () => {
  const name = chinese['shell.platformOverview'];
  assert.equal(translate('en', 'approval.toolDetails', { name, effects: 'write' }), `Tool: ${name} · Side effects: write`);
  assert.ok(translate('zh-CN', 'approval.toolDetails', { name, effects: 'write' }).includes(name));
  assert.equal(translate('en', 'approval.approve'), 'Approve this invocation');
});

test('run evidence labels include formatted counts without modifying event data', () => {
  assert.equal(translate('en', 'evidence.input', { count: 123 }), 'Input 123');
  assert.equal(translate('en', 'evidence.title'), 'Model and human activity');
});

test('conversation heading inserts the instance name intact', () => {
  const name = chinese['shell.platformOverview'];
  assert.equal(translate('en', 'conversation.startWith', { name }), `Start a conversation with ${name}`);
});

test('composer consent and execution limits are available in English', () => {
  assert.equal(translate('en', 'composer.send'), 'Send message');
  assert.match(translate('en', 'composer.consentError'), /data sharing and separate charges/);
});

test('run status and stream messages default to English', () => {
  assert.equal(translate('en', 'run.running'), 'Running');
  assert.equal(translate('en', 'run.reconnecting'), 'Reconnecting; output retained…');
});

test('activity and history messages preserve supplied user names', () => {
  const name = chinese['shell.platformOverview'];
  assert.equal(translate('en', 'history.owner', { application: name, user: 'user' }), `Application: ${name} · User: user`);
  assert.equal(translate('en', 'activity.delete'), 'Delete session?');
});
