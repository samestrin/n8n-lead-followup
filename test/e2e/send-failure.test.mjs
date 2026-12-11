import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  N8N, poll, leadByEmail, telegramFor, approvalUrl, submitForm, stubCalls, mailTo,
  uid, waitForStack, recreateN8n,
} from './helpers.mjs';

// SMTP points at a closed port on Mailpit, so the approved reply cannot be sent.
before(async () => {
  recreateN8n({ SMTP_PORT: '1' });
  await waitForStack();
}, { timeout: 240000 });

after(async () => {
  recreateN8n();
  await waitForStack();
}, { timeout: 240000 });

const notesFor = async (kind, leadId) => (await stubCalls())
  .filter((c) => c.kind === kind && c.body.text.startsWith(`Lead #${leadId}: `) && c.body.text.includes('could not be sent'));

test('AC3: a failed email send is recorded as failed with the reason, sent_at stays null, and the channels are told', { timeout: 120000 }, async () => {
  const email = `send-fail-${uid()}@example.com`;
  const res = await submitForm(`${N8N}/form/lead`, ['Send Fail Tester', email, '303-555-0143', 'AC unit is leaking water']);
  assert.ok(res.ok, `form submit status ${res.status}`);
  const [lead] = await poll(() => { const r = leadByEmail(email); return r[0]?.status === 'awaiting_approval' && r; }, { what: 'awaiting_approval' });
  const url = approvalUrl((await telegramFor(lead.id)).body.text);
  assert.ok(url, 'approval link sent');
  assert.ok((await submitForm(url, ['Approve'])).ok);

  const [failed] = await poll(() => { const r = leadByEmail(email); return r[0]?.send_result?.startsWith('failed: ') && r; },
    { timeout: 60000, what: 'failed send_result' });
  assert.match(failed.send_result, /ECONNREFUSED/, 'the reason is the real SMTP error');
  assert.equal(failed.sent_at, null);
  assert.equal(failed.status, 'approved');
  assert.equal(failed.decision, 'approve');
  assert.ok(!failed.send_result.includes('e2e-only'), 'no secret in the stored reason');

  await poll(async () => (await notesFor('telegram', lead.id)).length > 0, { what: 'send failure note on Telegram' });
  await sleep(3000);
  const [tg] = await notesFor('telegram', lead.id);
  assert.equal((await notesFor('telegram', lead.id)).length, 1, 'one Telegram note');
  assert.equal((await notesFor('slack', lead.id)).length, 1, 'one Slack note');
  assert.match(tg.body.text, /ECONNREFUSED/);
  assert.ok(!tg.body.text.includes('form-waiting'), 'the note has no approval link');
  assert.ok(!tg.body.text.includes('e2e-only'), 'no secret in the note');
  assert.equal(JSON.parse(leadByEmail(email)[0].notify_result).telegram.ok, true, 'note delivery is checked and recorded');
  assert.equal((await mailTo(email)).length, 0, 'no email was delivered');
});
