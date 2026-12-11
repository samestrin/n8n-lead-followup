// Branch 2 end-to-end: email leads over IMAP (GreenMail) and Slack (stub).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  N8N, poll, leadByEmail, telegramFor, slackFor, approvalUrl, submitForm,
  mailTo, mailBody, mailHeaders, uid, waitForStack, sendMail, stubCalls, emailRunsHolding, sql,
  stopN8n, startN8n,
} from './helpers.mjs';

before(waitForStack, { timeout: 240000 });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function emailLead({ subject = 'AC grinding noise', text = 'Our AC makes a grinding noise. Boulder.', headers, from } = {}) {
  const email = `kim-${uid()}@example.com`;
  const messageId = `<${uid()}@e2e.example>`;
  await sendMail({ from: from || `Kim Nguyen <${email}>`, subject, text, messageId, headers });
  return { email, messageId, subject };
}

async function scoredRow(email) {
  try {
    const [row] = await poll(() => {
      const r = leadByEmail(email);
      return r.length && r[0].status !== 'new' && r;
    }, { timeout: 60000, what: `scored email lead ${email}` });
    return row;
  } catch (error) {
    const runs = sql(`SELECT row_to_json(r) FROM (SELECT e.id, e."workflowId", e.status, right(d.data, 2500) AS tail FROM execution_entity e JOIN execution_data d ON d."executionId" = e.id WHERE e."workflowId" IN ('leadEmailIn0001', 'leadFollowup0001') ORDER BY e.id DESC LIMIT 4) r`);
    throw new Error(`${error.message}; recent email executions: ${JSON.stringify(runs)}`, { cause: error });
  }
}

test('AC1+AC3+AC5: email lead is saved, posted to Telegram and Slack, approve replies with Re: subject', async () => {
  const { email, messageId, subject } = await emailLead();
  const row = await scoredRow(email);
  assert.equal(row.source, 'email');
  assert.equal(row.name, 'Kim Nguyen');
  assert.equal(row.subject, subject);
  assert.match(row.message, /^Subject: AC grinding noise\n\nOur AC makes a grinding noise/);

  const tg = await telegramFor(row.id);
  const sl = await slackFor(row.id);
  assert.equal(sl.body.channel, 'C0E2E');
  assert.equal(sl.auth, 'Bearer e2e-only');
  assert.equal(sl.body.unfurl_links, false);
  assert.equal(sl.body.mrkdwn, false);
  const url = approvalUrl(tg.body.text);
  assert.ok(url);
  assert.equal(approvalUrl(sl.body.text), url, 'Slack and Telegram share one approval link');

  assert.ok((await submitForm(url, ['Approve'])).ok);
  const mails = await poll(async () => { const m = await mailTo(email); return m.length && m; }, { what: 'reply in Mailpit' });
  assert.equal(mails.length, 1);
  const full = await mailBody(mails[0].ID);
  assert.equal(full.Subject, `Re: ${subject}`);
  const headers = await mailHeaders(mails[0].ID);
  assert.deepEqual(headers['In-Reply-To'], [messageId]);
  assert.deepEqual(headers.References, [messageId]);
  const replyMessageId = headers['Message-Id']?.[0];
  assert.ok(replyMessageId);
  assert.notEqual(replyMessageId, messageId);
  const replies = await poll(() => {
    const rows = sql(`SELECT row_to_json(r) FROM demo.lead_replies r WHERE lead_id = ${row.id}`);
    return rows.length && rows;
  }, { what: 'stored reply Message-ID' });
  assert.deepEqual(replies, [{ lead_id: row.id, message_id: replyMessageId }]);
});

test('AC2: replies to any stored reply append notes and notify once without making leads', async () => {
  const { email, messageId, subject } = await emailLead({ subject: 'Reply threading' });
  const row = await scoredRow(email);
  assert.ok((await submitForm(approvalUrl((await telegramFor(row.id)).body.text), ['Approve'])).ok);
  const mails = await poll(async () => { const m = await mailTo(email); return m.length && m; }, { what: 'first approved reply' });
  const firstReplyId = (await mailHeaders(mails[0].ID))['Message-Id'][0];

  const approved = await poll(() => {
    const [lead] = leadByEmail(email);
    return lead?.send_result === 'sent' && lead;
  }, { what: 'sent result on the approved lead' });
  assert.equal(approved.status, 'approved');

  const replyNoticeCalls = async () => (await stubCalls()).filter((c) =>
    c.kind === 'telegram' && c.body.text.startsWith(`Reply on lead #${row.id}:`));
  let expectedNotices = 0;
  const sendResponse = async (text, headers, { expectFullNote = true } = {}) => {
    const incomingMessageId = `<${uid()}@e2e.example>`;
    await sendMail({ from: email, subject: `Re: ${subject}`, text, messageId: incomingMessageId, headers });
    expectedNotices += 1;
    await poll(() => {
      const runs = sql(`SELECT row_to_json(r) FROM (SELECT e.id, e.status FROM execution_entity e JOIN execution_data d ON d."executionId" = e.id WHERE e."workflowId" = 'leadFollowup0001' AND strpos(d.data, '${incomingMessageId}') > 0 ORDER BY e.id DESC) r`);
      return runs.some((r) => r.status === 'success') && runs;
    }, { what: `successful reply execution ${incomingMessageId}` });
    const rows = leadByEmail(email);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, approved.status);
    assert.equal(rows[0].send_result, approved.send_result);
    if (expectFullNote) assert.ok(rows[0].notes.includes(text));
    const notices = await replyNoticeCalls();
    assert.equal(notices.length, expectedNotices);
    assert.equal(notices.filter((c) => c.body.text.includes(text.slice(0, 100))).length, 1);
  };

  await sendResponse('First customer follow-up', { 'In-Reply-To': firstReplyId });
  await sendResponse('Second customer follow-up', { 'In-Reply-To': firstReplyId });

  const secondReplyId = `<second-${uid()}@business.example>`;
  sql(`WITH inserted AS (INSERT INTO demo.lead_replies (lead_id, message_id) VALUES (${row.id}, '${secondReplyId}') RETURNING lead_id, message_id) SELECT row_to_json(inserted) FROM inserted`);
  await sendResponse('Response naming the second reply', {
    References: `${messageId} <unknown@e2e.example> ${secondReplyId}`,
  });

  const [original] = leadByEmail(email);
  assert.ok(original.notes.indexOf('First customer follow-up') < original.notes.indexOf('Second customer follow-up'));
  assert.ok(original.notes.includes('Response naming the second reply'));
  assert.equal((await replyNoticeCalls()).length, 3);

  await sendResponse('A'.repeat(2000), { 'In-Reply-To': firstReplyId }, { expectFullNote: false });
  assert.ok(leadByEmail(email)[0].notes.includes('A'.repeat(500)), 'the normalized first long reply is retained');
  await sendResponse('B'.repeat(2000), { References: firstReplyId }, { expectFullNote: false });
  const [capped] = leadByEmail(email);
  assert.equal(capped.notes.length, 4000);
  assert.ok(capped.notes.includes('B'.repeat(500)), 'the latest reply is retained at the cap');
  assert.equal(capped.status, approved.status);
  assert.equal(capped.send_result, approved.send_result);
  assert.equal((await replyNoticeCalls()).length, 5);

  const unthreadedText = `Same sender and subject, no threading ${uid()}`;
  await sendMail({ from: email, subject: `Re: ${subject}`, text: unthreadedText, messageId: `<${uid()}@e2e.example>` });
  await poll(() => leadByEmail(email).length === 2 && leadByEmail(email), { what: 'new lead without threading headers' });
  const rows = leadByEmail(email);
  assert.equal(rows.filter((r) => r.message.includes(unthreadedText)).length, 1);
  assert.equal((await replyNoticeCalls()).length, 5);
});

test('AC5: a reply mail fetched twice appends one note and sends one reply notice', { timeout: 240000 }, async () => {
  const { email, subject } = await emailLead({ subject: 'Repeated reply mail' });
  const row = await scoredRow(email);
  assert.ok((await submitForm(approvalUrl((await telegramFor(row.id)).body.text), ['Approve'])).ok);
  const mails = await poll(async () => { const m = await mailTo(email); return m.length && m; }, { what: 'approved reply' });
  const replyId = (await mailHeaders(mails[0].ID))['Message-Id'][0];

  const text = `Customer answer fetched twice ${uid()}`;
  const incomingMessageId = `<${uid()}@e2e.example>`;
  await sendMail({ from: email, subject: `Re: ${subject}`, text, messageId: incomingMessageId, headers: { 'In-Reply-To': replyId } });
  await poll(async () => (await stubCalls()).filter((c) => c.kind === 'slack' && c.body.text?.includes(text)).length,
    { what: 'first reply notice' });
  const channelCalls = async () => (await stubCalls()).filter((c) => c.kind === 'telegram' || c.kind === 'slack');
  const before = (await channelCalls()).length;
  // The mail stays unread, so the recovery scan on reconnect fetches it again.
  stopN8n();
  startN8n();
  await waitForStack();
  await poll(() => emailRunsHolding(incomingMessageId).length >= 2, { timeout: 90000, what: 'a repeated fetch of the reply mail' });
  // The email-in run does not wait for the follow-up run, so wait for both follow-up runs to finish.
  await poll(() => {
    const runs = sql(`SELECT row_to_json(r) FROM (SELECT e.id, e.status FROM execution_entity e JOIN execution_data d ON d."executionId" = e.id WHERE e."workflowId" = 'leadFollowup0001' AND strpos(d.data, '${incomingMessageId}') > 0) r`);
    return runs.filter((r) => r.status === 'success').length >= 2 && runs;
  }, { timeout: 90000, what: `two finished follow-up runs for ${incomingMessageId}` });
  // A control mail sent after the restart is notified, so the channels still work after the repeat.
  const control = await emailLead();
  await slackFor((await scoredRow(control.email)).id);

  const rows = leadByEmail(email);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].notes.split(text).length - 1, 1, 'one note for the reply mail');
  const notices = (await stubCalls()).filter((c) => c.body.text?.includes(text));
  assert.equal(notices.filter((c) => c.kind === 'telegram').length, 1, 'one Telegram reply notice');
  assert.equal(notices.filter((c) => c.kind === 'slack').length, 1, 'one Slack reply notice');
  const later = (await channelCalls()).slice(before);
  assert.deepEqual(later.filter((c) => /#(?:undefined|null)\b/.test(c.body.text) || c.body.text?.includes(`#${row.id}:`)), [],
    'the repeated fetch sends nothing to the channels for this lead');
});

test('AC4: trusted failed sender authentication is saved and warned without auto-reject', async () => {
  const { email } = await emailLead({
    subject: 'Sender authentication failed',
    headers: { 'Authentication-Results': 'mx.google.com; spf=fail smtp.mailfrom=example.com; dkim=pass; dmarc=fail header.from=example.com' },
  });
  const row = await scoredRow(email);
  assert.equal(row.sender_auth, 'fail');
  assert.equal(row.status, 'awaiting_approval');
  const tg = await telegramFor(row.id);
  assert.ok(tg.body.text.includes('sender not verified'));
  assert.ok(approvalUrl(tg.body.text), 'a failed sender check still allows human approval');
});

test('AC1: the same Message-ID twice makes one row', async () => {
  const email = `kim-${uid()}@example.com`;
  const messageId = `<${uid()}@e2e.example>`;
  await sendMail({ from: email, subject: 'Furnace', text: 'Furnace out', messageId });
  await scoredRow(email);
  await sendMail({ from: email, subject: 'Furnace', text: 'Furnace out', messageId });
  // A later control mail proves the inbox was fetched after the duplicate arrived.
  const control = await emailLead();
  await scoredRow(control.email);
  assert.equal(leadByEmail(email).length, 1);
});

test('T5: an unread Message-ID is deduped when the same mail is fetched again', async () => {
  const { email, messageId } = await emailLead({ subject: 'Repeated unread Message-ID' });
  await scoredRow(email);
  // n8n's recovery scan runs when the IMAP trigger reconnects on activation.
  stopN8n();
  startN8n();
  await waitForStack();
  const runs = await poll(() => {
    const r = emailRunsHolding(messageId);
    return r.length >= 2 && r;
  }, { timeout: 90000, what: 'a repeated fetch of the same Message-ID' });
  assert.ok(runs.length >= 2);
  assert.equal(leadByEmail(email).length, 1);
});

test('T5: mail fetched before an n8n stop is saved once after restart, including without Message-ID', { timeout: 240000 }, async () => {
  const email = `restart-${uid()}@example.com`;
  const subject = `Restart without Message-ID ${uid()}`;
  const locker = spawn('scripts/e2e-compose.sh', [
    'exec', '-T', 'postgres', 'psql', '-U', 'n8n', '-d', 'n8n', '-v', 'ON_ERROR_STOP=1', '-c',
    'BEGIN; LOCK TABLE demo.leads IN ACCESS EXCLUSIVE MODE; SELECT pg_sleep(60); COMMIT;',
  ], { stdio: 'ignore' });
  let lockPid;
  let stopped = false;
  try {
    lockPid = await poll(() => sql(`SELECT row_to_json(x) FROM (SELECT l.pid FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE c.relname = 'leads' AND l.mode = 'AccessExclusiveLock' AND l.granted AND l.pid <> pg_backend_pid()) x`)[0]?.pid,
      { what: 'the test lock on demo.leads' });
    await sendMail({ from: email, subject, text: 'Furnace stopped during intake', date: 'Mon, 8 Dec 2026 10:00:00 +0000' });
    await poll(() => sql("SELECT row_to_json(x) FROM (SELECT pid FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND wait_event_type = 'Lock' AND query LIKE 'INSERT INTO demo.leads%') x")[0]?.pid,
      { what: 'email save blocked after the mail was fetched' });
    stopN8n();
    stopped = true;
    // Release the lock only after n8n stops so recovery cannot start early.
    if (lockPid) {
      sql(`SELECT row_to_json(x) FROM (SELECT pg_terminate_backend(${lockPid}) AS terminated) x`);
      lockPid = undefined;
    }
    locker.kill();
    // Postgres may finish an insert it already received even after n8n is killed.
    // The recovery guarantee is one final row, not a missing row at this instant.
  } finally {
    if (lockPid) sql(`SELECT row_to_json(x) FROM (SELECT pg_terminate_backend(${lockPid}) AS terminated) x`);
    locker.kill();
    if (stopped) {
      startN8n();
      await waitForStack();
    }
  }

  const row = await scoredRow(email);
  assert.match(row.external_id, /^email:[0-9a-f]{64}$/);
  assert.equal(leadByEmail(email).length, 1);
  // The interrupted execution may never be stored. Restart after recovery finishes
  // so two stored executions prove that the same unread mail was fetched again.
  stopN8n();
  startN8n();
  await waitForStack();
  const runs = await poll(() => {
    const r = emailRunsHolding(subject);
    return r.length >= 2 && r;
  }, { timeout: 90000, what: 'repeated fetches after restart' });
  assert.ok(runs.length >= 2);
  assert.equal(leadByEmail(email).length, 1);
});

for (const [label, opts] of [
  ['auto-reply', { headers: { 'Auto-Submitted': 'auto-replied' } }],
  ['bulk mail', { headers: { Precedence: 'bulk' } }],
  ['no-reply sender', { from: 'noreply@shop.example' }],
  ['own address', { from: 'service@summitridge.example' }],
]) {
  test(`AC2: ${label} makes no row`, async () => {
    const before = (await stubCalls()).length;
    const skipped = await emailLead({ ...opts, subject: `skip ${label}` });
    const control = await emailLead();
    await scoredRow(control.email);
    const addr = opts.from || skipped.email;
    assert.equal(leadByEmail(addr).filter((r) => r.subject === `skip ${label}`).length, 0);
    const after = await stubCalls();
    assert.ok(!after.slice(before).some((c) => c.body?.text?.includes?.(`skip ${label}`)));
  });
}

test('AC4: a failing Slack post does not stop the flow', async () => {
  const { email } = await emailLead({ subject: 'Slack down', text: 'Heat pump iced over STUB_SLACK_FAIL' });
  const row = await scoredRow(email);
  assert.equal(row.status, 'awaiting_approval');
  const tg = await telegramFor(row.id);
  assert.ok((await stubCalls()).some((c) => c.kind === 'slack' && c.failed && c.body.text.includes(`#${row.id}:`)));
  assert.ok((await submitForm(approvalUrl(tg.body.text), ['Reject'])).ok);
  const [done] = await poll(() => { const r = leadByEmail(email); return r[0]?.decision && r; }, { what: 'decision' });
  assert.equal(done.status, 'rejected');
  await sleep(1000);
  assert.equal((await mailTo(email)).length, 0);
});

test('AC3: approve from the Slack link counts once', async () => {
  const { email } = await emailLead({ subject: 'Tune-up' });
  const row = await scoredRow(email);
  const url = approvalUrl((await slackFor(row.id)).body.text.replace(/&amp;/g, '&'));
  assert.ok((await submitForm(url, ['Approve'])).ok);
  await poll(async () => (await mailTo(email)).length === 1, { what: 'one reply' });
  await submitForm(url, ['Approve']).catch(() => {});
  await sleep(2000);
  assert.equal((await mailTo(email)).length, 1);
  assert.equal(leadByEmail(email)[0].status, 'approved');
});

test('T2: a 5 MB attachment makes a lead and never enters n8n execution data', async () => {
  const email = `kim-${uid()}@example.com`;
  const messageId = `<${uid()}@e2e.example>`;
  const filename = `photo-${uid()}.bin`;
  const content = Buffer.alloc(5 * 1024 * 1024, 'unit nameplate photo ');
  await sendMail({ from: `Kim Nguyen <${email}>`, subject: 'Furnace photo', text: 'Photo of the furnace attached.', messageId, attachment: { filename, content } });
  const row = await scoredRow(email);
  assert.equal(row.external_id, messageId);
  assert.match(row.message, /^Subject: Furnace photo\n\nPhoto of the furnace attached\.$/);

  // The trigger's run is stored once it ends; it holds the Message-ID in its trigger output.
  const needles = [filename, 'unit nameplate photo', content.subarray(0, 300).toString('base64')];
  const runs = await poll(() => { const r = emailRunsHolding(messageId, needles); return r.length && r; }, { what: `email-in run for ${messageId}` });
  for (const run of runs) {
    assert.deepEqual(run.found, [false, false, false], `run ${run.id} holds the attachment (name, text, base64)`);
    assert.ok(run.size < 100000, `run ${run.id} data is ${run.size} characters`);
  }
});

test('AC1: contact-form relay mail uses the Reply-To address', async () => {
  const customer = `dana-${uid()}@example.org`;
  await sendMail({
    from: 'Website Form <noreply@wpforms.example>',
    subject: 'New contact form entry',
    text: 'Name: Dana\nMessage: furnace short-cycling',
    messageId: `<${uid()}@e2e.example>`,
    headers: { 'Reply-To': `Dana Reyes <${customer}>` },
  });
  const row = await scoredRow(customer);
  assert.equal(row.name, 'Dana Reyes');
  assert.equal(row.email, customer);
});
