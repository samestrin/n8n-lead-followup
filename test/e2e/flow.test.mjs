// End-to-end: real n8n + Postgres + Mailpit, fake LLM and Telegram (test/stub).
// Start first: npm run e2e:up
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import {
  N8N, poll, leadByEmail, leadByCallSid, telegramFor, approvalUrl, submitForm,
  mailTo, mailBody, postCall, uid, callSid, waitForStack, sql, restartN8n,
} from './helpers.mjs';

before(waitForStack, { timeout: 240000 });

async function formLead(message = 'Furnace is blowing cold air') {
  const email = `e2e-${uid()}@example.com`;
  const res = await submitForm(`${N8N}/form/lead`, ['E2E Tester', email, '303-555-0142', message]);
  assert.ok(res.ok, `form submit status ${res.status}`);
  const [lead] = await poll(() => {
    const rows = leadByEmail(email);
    return rows.length && rows[0].status !== 'new' && rows;
  }, { what: `scored lead for ${email}` });
  return { email, lead };
}

test('AC1+AC2: form lead is saved, scored, and sent to Telegram with an approval link and no email yet', async () => {
  const { email, lead } = await formLead();
  assert.equal(lead.source, 'form');
  assert.equal(lead.status, 'awaiting_approval');
  assert.equal(lead.priority, 'hot');
  assert.ok(lead.reason && lead.draft);
  const tg = await telegramFor(lead.id);
  assert.equal(tg.body.chat_id, '1');
  assert.deepEqual(tg.body.link_preview_options, { is_disabled: true });
  assert.equal(tg.body.parse_mode, undefined);
  assert.ok(approvalUrl(tg.body.text));
  assert.equal((await mailTo(email)).length, 0, 'no email before approval');
});

test('AC3: approve sends one email; a second submit changes nothing', async () => {
  const { email, lead } = await formLead();
  const url = approvalUrl((await telegramFor(lead.id)).body.text);
  assert.ok((await submitForm(url, ['Approve'])).ok);

  const [done] = await poll(() => {
    const rows = leadByEmail(email);
    return rows[0]?.sent_at && rows;
  }, { what: 'sent_at' });
  assert.equal(done.status, 'approved');
  assert.equal(done.decision, 'approve');
  assert.equal(done.send_result, 'sent');

  const mails = await poll(async () => { const m = await mailTo(email); return m.length && m; }, { what: 'email in Mailpit' });
  assert.equal(mails.length, 1);
  const full = await mailBody(mails[0].ID);
  assert.equal(full.Subject, 'Re: your request to Summit Ridge Heating & Air');
  assert.ok(full.Text.includes(done.draft.split('\n')[0]));
  assert.ok(!full.Text.includes('n8n'), 'no n8n attribution in the email');

  await submitForm(url, ['Reject']).catch(() => {});
  await new Promise((r) => setTimeout(r, 2000));
  const [after] = leadByEmail(email);
  assert.equal(after.status, 'approved');
  assert.equal(after.decision, 'approve');
  assert.equal((await mailTo(email)).length, 1);
});

test('AC3: reject sends nothing', async () => {
  const { email, lead } = await formLead();
  const url = approvalUrl((await telegramFor(lead.id)).body.text);
  assert.ok((await submitForm(url, ['Reject'])).ok);
  const [done] = await poll(() => { const r = leadByEmail(email); return r[0]?.decision && r; }, { what: 'decision' });
  assert.equal(done.status, 'rejected');
  assert.equal(done.sent_at, null);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal((await mailTo(email)).length, 0);
});

for (const [label, marker, reason] of [
  ['bad JSON', 'STUB_BAD_JSON', /no JSON object in model reply/],
  ['LLM HTTP 500', 'STUB_HTTP_500', /LLM error 500: \{"error":"stub failure"\}/],
]) {
  test(`AC4: ${label} -> needs_review, Telegram says so, no approval link`, async () => {
    const { email, lead } = await formLead(`My AC is broken ${marker}`);
    assert.equal(lead.status, 'needs_review');
    assert.equal(lead.priority, null);
    const tg = await telegramFor(lead.id);
    assert.match(tg.body.text, /NEEDS REVIEW/);
    assert.match(tg.body.text, reason);
    assert.doesNotMatch(tg.body.text, /Bearer|empty model reply/);
    assert.equal(approvalUrl(tg.body.text), null);
    assert.equal((await mailTo(email)).length, 0);
  });
}

test('missed-call webhook needs basic auth', async () => {
  const good = { CallSid: callSid(), From: '+13035550199', CallStatus: 'no-answer' };
  assert.equal((await postCall(good, { auth: null })).status, 401);
  const wrong = `Basic ${Buffer.from('twilio:wrong').toString('base64')}`;
  assert.equal((await postCall(good, { auth: wrong })).status, 401);
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(leadByCallSid(good.CallSid).length, 0);
});

test('AC1: bad missed-call payload gets 400 and makes no row', async () => {
  const before = sql('SELECT row_to_json(x) FROM (SELECT count(*)::int AS n FROM demo.leads) x')[0].n;
  const res = await postCall({ CallSid: 'nope', From: 'anonymous', CallStatus: 'completed' });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.ok(body.errors.length >= 3);
  const after = sql('SELECT row_to_json(x) FROM (SELECT count(*)::int AS n FROM demo.leads) x')[0].n;
  assert.equal(after, before);
});

test('AC1+AC3: missed call is a phone lead; approve logs would_send_sms and sends no email', async () => {
  const sid = callSid();
  const res = await postCall({ CallSid: sid, From: '+13035550199', To: '+17205550100', CallStatus: 'no-answer', TranscriptionText: 'AC died, 95 degrees' });
  assert.equal(res.status, 202);
  const [lead] = await poll(() => { const r = leadByCallSid(sid); return r[0]?.status === 'awaiting_approval' && r; }, { what: 'scored call lead' });
  assert.equal(lead.source, 'missed_call');
  assert.equal(lead.phone, '+13035550199');

  // A retried webhook with the same CallSid does not make a second lead.
  assert.equal((await postCall({ CallSid: sid, From: '+13035550199', CallStatus: 'no-answer' })).status, 202);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(leadByCallSid(sid).length, 1);

  const url = approvalUrl((await telegramFor(lead.id)).body.text);
  assert.ok((await submitForm(url, ['Approve'])).ok);
  const [done] = await poll(() => { const r = leadByCallSid(sid); return r[0]?.send_result && r; }, { what: 'send_result' });
  assert.equal(done.status, 'approved');
  assert.equal(done.send_result, 'would_send_sms');
  assert.equal(done.sent_at, null);
});

test('a pending approval still works after n8n restarts (workflow is re-imported on start)', { timeout: 240000 }, async () => {
  const { email, lead } = await formLead('Heat is out, restart test');
  const url = approvalUrl((await telegramFor(lead.id)).body.text);
  restartN8n();
  await waitForStack();
  assert.ok((await submitForm(url, ['Approve'])).ok);
  const [done] = await poll(() => { const r = leadByEmail(email); return r[0]?.sent_at && r; }, { what: 'sent_at after restart' });
  assert.equal(done.status, 'approved');
  assert.equal((await mailTo(email)).length, 1);
});
