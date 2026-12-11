import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact, redactDelivery } from '../../src/redact.js';

const telegramToken = '123456789:AAH3f9K2mQ8vX7nL4pR6sT1uW5yZ0aBcDeFg';
// Fake token, built at runtime so secret scanners do not flag the test file.
const bearerToken = ['xoxb', '123456789012', 'abcdefghijklmnop'].join('-');

// Real n8n output and stack shape: https://community.n8n.io/t/asana-node-oauth-issues-500-internal-server-error-401-not-authorized/11369
// Secret sentinels are inserted into that real output for this regression.
const n8nError = {
  message: `401 - Request failed for https://api.telegram.org/bot${telegramToken}/sendMessage`,
  name: 'Error',
  stack: `Error: Request failed with status code 401\n    at createError (/usr/local/lib/node_modules/n8n/node_modules/axios/lib/core/createError.js:16:15)\n    at settle (/usr/local/lib/node_modules/n8n/node_modules/axios/lib/core/settle.js:17:12)\nAuthorization: Bearer ${bearerToken}`,
};

test('redact: real n8n error output cannot retain configured, Telegram URL, or Bearer secrets', () => {
  const output = redact(n8nError, ['configured-llm-key']);
  assert.ok(output.includes('Request failed with status code 401'));
  assert.ok(output.includes('/bot[REDACTED]/sendMessage'));
  assert.ok(output.includes('Bearer [REDACTED]'));
  assert.ok(!output.includes(telegramToken));
  assert.ok(!output.includes(bearerToken));
});

test('redact: configured secret values are replaced everywhere, including inside JSON', () => {
  const output = redact('first=configured-llm-key; second=configured-llm-key', ['configured-llm-key', '']);
  assert.equal(output, 'first=[REDACTED]; second=[REDACTED]');
});

test('redact: configured secrets containing regex characters are literal', () => {
  assert.equal(redact('key=a+b[c] and good=a-b[c]', ['a+b[c]']), 'key=[REDACTED] and good=a-b[c]');
});

test('redact: Telegram tokens are caught even when not supplied as configured secrets', () => {
  const output = redact(`POST https://api.telegram.org/bot${telegramToken}/sendMessage failed`);
  assert.equal(output, 'POST https://api.telegram.org/bot[REDACTED]/sendMessage failed');
});

test('redact: known-good operational text is unchanged', () => {
  const good = [
    'Lead #42: Telegram delivered and Slack delivered.',
    'Request failed with status code 503: service temporarily unavailable',
    'The bearer of this message is lead #7; no credentials are present.',
    'https://api.telegram.org/bot/sendMessage is only a documentation path.',
  ];
  for (const text of good) assert.equal(redact(text, ['configured-llm-key']), text);
});

test('redactDelivery: only failure detail is rewritten', () => {
  const failed = redactDelivery({ ok: false, error: n8nError }, ['configured-llm-key']);
  assert.equal(failed.ok, false);
  assert.ok(!failed.error.includes(telegramToken));
  assert.ok(!failed.error.includes(bearerToken));
  assert.deepEqual(redactDelivery({ ok: true }), { ok: true });
  assert.deepEqual(redactDelivery({ ok: null, skipped: true }), { ok: null, skipped: true });
});
