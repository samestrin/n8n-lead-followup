import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  N8N, poll, leadByEmail, telegramFor, approvalUrl, submitForm, stubCalls, mailTo,
  uid, waitForStack,
} from './helpers.mjs';

before(waitForStack, { timeout: 240000 });

// APPROVAL_WAIT_SECONDS in test/e2e/test.env, plus room for n8n's wait tracker.
const EXPIRY_TIMEOUT = 240000;

const notesFor = async (kind, leadId) => (await stubCalls())
  .filter((c) => c.kind === kind && c.body.text.startsWith(`Lead #${leadId}: `) && c.body.text.includes('expired'));

test('AC2: an approval wait that times out makes the lead expired, sends one note, and a late submit changes nothing', { timeout: EXPIRY_TIMEOUT + 60000 }, async () => {
  const email = `expiry-${uid()}@example.com`;
  const res = await submitForm(`${N8N}/form/lead`, ['Expiry Tester', email, '303-555-0142', 'Furnace noise, call me next week']);
  assert.ok(res.ok, `form submit status ${res.status}`);
  const [lead] = await poll(() => { const r = leadByEmail(email); return r[0]?.status === 'awaiting_approval' && r; }, { what: 'awaiting_approval' });
  const url = approvalUrl((await telegramFor(lead.id)).body.text);
  assert.ok(url, 'approval link sent');

  const [expired] = await poll(() => { const r = leadByEmail(email); return r[0]?.status === 'expired' && r; },
    { timeout: EXPIRY_TIMEOUT, every: 1000, what: 'expired status' });
  assert.equal(expired.decision, null);
  assert.equal(expired.decided_at, null);

  await poll(async () => (await notesFor('telegram', lead.id)).length > 0, { what: 'expiry note on Telegram' });
  await sleep(3000);
  assert.equal((await notesFor('telegram', lead.id)).length, 1, 'one Telegram note');
  assert.equal((await notesFor('slack', lead.id)).length, 1, 'one Slack note');
  assert.ok(!(await notesFor('telegram', lead.id))[0].body.text.includes('form-waiting'), 'the note has no approval link');
  assert.equal(JSON.parse(leadByEmail(email)[0].notify_result).telegram.ok, true, 'note delivery is checked and recorded');

  await submitForm(url, ['Approve'], { timeout: 3000 }).catch(() => {});
  await sleep(3000);
  const [after] = leadByEmail(email);
  assert.equal(after.status, 'expired');
  assert.equal(after.decision, null);
  assert.equal(after.sent_at, null);
  assert.equal((await mailTo(email)).length, 0, 'no email after a late submit');
  assert.equal((await notesFor('telegram', lead.id)).length, 1, 'still one note');
});
