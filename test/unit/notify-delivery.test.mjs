import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkDelivery, summarizeDelivery, noteMessages, expiredNote, sendFailedNote } from '../../src/notify.js';

test('delivery: Telegram HTTP 200 with ok true succeeds', () => {
  assert.deepEqual(checkDelivery('telegram', { statusCode: 200, body: { ok: true, result: { message_id: 1 } } }), { ok: true });
});

test('delivery: Telegram ok false fails with its API description', () => {
  assert.deepEqual(checkDelivery('telegram', { statusCode: 200, body: { ok: false, description: 'chat not found' } }), { ok: false, error: 'chat not found' });
});

test('delivery: Telegram HTTP error output fails instead of stopping the workflow', () => {
  const result = checkDelivery('telegram', { error: { message: 'Request failed with status code 500' } });
  assert.equal(result.ok, false);
  assert.match(result.error, /status code 500/);
});

test('delivery: Slack HTTP 200 with ok false fails with its API error', () => {
  assert.deepEqual(checkDelivery('slack', { statusCode: 200, body: { ok: false, error: 'not_in_channel' } }), { ok: false, error: 'not_in_channel' });
});

test('delivery: Slack HTTP error output fails and skipped optional Slack is neutral', () => {
  assert.equal(checkDelivery('slack', { error: 'Request failed with status code 500' }).ok, false);
  assert.deepEqual(checkDelivery('slack', { skipped: true }), { ok: null, skipped: true });
});

test('delivery: one working channel keeps the lead deliverable and both failing does not', () => {
  const one = summarizeDelivery({ telegram: { ok: false, error: 'down' }, slack: { ok: true } });
  assert.equal(one.delivered, true);
  assert.deepEqual(JSON.parse(one.notifyResult), { telegram: { ok: false, error: 'down' }, slack: { ok: true } });

  const none = summarizeDelivery({ telegram: { ok: false, error: 'down' }, slack: { ok: false, error: 'not_in_channel' } });
  assert.equal(none.delivered, false);

  const bareFailure = summarizeDelivery({ telegram: { ok: false, error: 'down' }, slack: { ok: null, skipped: true } });
  assert.equal(bareFailure.delivered, false);
});

test('delivery: reusable notes use the same Telegram and Slack message shapes', () => {
  const messages = noteMessages('Lead #42 expired <without> a decision & needs review');
  assert.ok(messages.telegram.text.includes('Lead #42 expired'));
  assert.equal(messages.telegram.link_preview_options.is_disabled, true);
  assert.ok(messages.slack.text.includes('&lt;without&gt;'));
  assert.ok(messages.slack.text.includes('&amp;'));
  assert.equal(messages.slack.mrkdwn, false);
});

test('expiry note names the lead and says no reply was sent', () => {
  const note = expiredNote({ id: 42, name: 'Pat', email: 'pat@example.com' });
  assert.match(note, /^Lead #42: /);
  assert.match(note, /expired/);
  assert.match(note, /No reply was sent/);
  assert.match(note, /Pat/);
  assert.ok(!note.includes('form-waiting'), 'no approval link in the note');
  assert.match(expiredNote({ id: 7, name: null, phone: '+13035550199' }), /\(no name\).*\+13035550199/);
});

test('send failure note names the lead, the reason, and says no reply went out', () => {
  const note = sendFailedNote({ id: 42, name: 'Pat', email: 'pat@example.com' }, 'connect ECONNREFUSED 172.18.0.3:1');
  assert.match(note, /^Lead #42: /);
  assert.match(note, /could not be sent/);
  assert.match(note, /connect ECONNREFUSED 172\.18\.0\.3:1/);
  assert.match(note, /pat@example\.com/);
  assert.ok(!note.includes('form-waiting'), 'no approval link in the note');
  assert.match(sendFailedNote({ id: 7, name: null, email: 'x@y.z' }, ''), /\(unknown error\)/);
  assert.ok(sendFailedNote({ id: 7, email: 'x@y.z' }, 'e'.repeat(5000)).length < 1000, 'a long reason is cut');
});
