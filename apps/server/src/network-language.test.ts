import assert from 'node:assert/strict';
import { test } from 'node:test';
import { endpointURL, pinTarget } from './network';

test('network policy errors retain codes and actionable English guidance', async () => {
  assert.throws(() => endpointURL('not a url'), { code: 'network_denied', message: 'Enter a valid HTTP or HTTPS URL' });
  assert.throws(() => endpointURL('http://internal.example'), (error: any) => error.code === 'network_denied' && /GANYX_ALLOWED_PRIVATE_ORIGINS/.test(error.message) && /HTTPS/.test(error.message) && /restart/i.test(error.message));
  await assert.rejects(pinTarget('https://internal.example', {}, async () => { throw new Error('private details'); }), (error: any) => error.code === 'dns_failed' && /DNS/.test(error.message) && !error.message.includes('private details'));
});
