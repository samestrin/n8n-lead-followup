import { test } from 'node:test';
import assert from 'node:assert/strict';
import { telegramMessage, slackMessage, telegramReplyMessage, slackReplyMessage, emailFromDraft, TELEGRAM_MAX } from '../../src/notify.js';
import { loadBusiness } from '../../src/config.js';

const business = loadBusiness();
const row = {
  id: 7, source: 'form', name: 'Pat Lee', email: 'pat@example.com', phone: '+13035550142',
  message: 'Furnace blowing cold air *bold* <b>x</b>',
};
const scored = { status: 'scored', priority: 'hot', reason: 'No heat', draft: 'Hi Pat, help is on the way today.' };
const review = { status: 'needs_review', priority: null, reason: null, draft: null, error: 'model reply is not valid JSON' };
const url = 'http://n8n.local/form-waiting/123';

test('telegram: scored lead has priority, lead, draft and approval link', () => {
  const m = telegramMessage(row, scored, url);
  for (const s of ['HOT', 'Pat Lee', 'pat@example.com', '+13035550142', 'Furnace blowing cold air', 'No heat', 'Hi Pat, help is on the way today.', url, '#7']) {
    assert.ok(m.text.includes(s), `missing ${s}`);
  }
});

test('telegram: plain text and no link previews', () => {
  const m = telegramMessage(row, scored, url);
  assert.equal(m.parse_mode, undefined);
  assert.deepEqual(m.link_preview_options, { is_disabled: true });
  assert.equal(m.chat_id, undefined, 'chat id is added by the workflow from env');
});

test('telegram: needs_review has the error and no approval link', () => {
  const m = telegramMessage(row, review, url);
  assert.match(m.text, /NEEDS REVIEW/);
  assert.ok(m.text.includes('model reply is not valid JSON'));
  assert.match(m.text, /by hand/);
  assert.ok(!m.text.includes(url));
  assert.ok(!m.text.includes('form-waiting'));
});

test('telegram: long text is cut to the Telegram limit and keeps the link', () => {
  const m = telegramMessage({ ...row, message: 'x'.repeat(5000) }, { ...scored, draft: 'y'.repeat(2000) }, url);
  assert.ok(m.text.length <= TELEGRAM_MAX);
  assert.ok(m.text.includes(url));
});

test('telegram: missing name and contact show placeholders', () => {
  const m = telegramMessage({ ...row, name: null, email: null }, scored, url);
  assert.match(m.text, /\(no name\)/);
  assert.ok(!m.text.includes('null'));
});

test('email: built from the draft and business config', () => {
  const e = emailFromDraft(row, scored, business);
  assert.equal(e.to, 'pat@example.com');
  assert.equal(e.from, `"${business.name}" <${business.fromEmail}>`);
  assert.equal(e.subject, `Re: your request to ${business.name}`);
  assert.equal(e.text, scored.draft);
});

test('email: an email lead replies to its original Message-ID', () => {
  const external_id = '<original@customer.example>';
  const e = emailFromDraft({ ...row, source: 'email', external_id }, scored, business);
  assert.equal(e.inReplyTo, external_id);
  assert.equal(e.references, external_id);
});

test('email: a fallback external ID is not used as a threading header', () => {
  const e = emailFromDraft({ ...row, source: 'email', external_id: `email:${'a'.repeat(64)}` }, scored, business);
  assert.equal(e.inReplyTo, undefined);
  assert.equal(e.references, undefined);
});

test('email: no email address means no email', () => {
  assert.equal(emailFromDraft({ ...row, email: null }, scored, business), null);
});

test('telegram: email leads are labelled as email', () => {
  assert.match(telegramMessage({ ...row, source: 'email' }, scored, url).text, /\(email\)/);
});

test('approval: sender not verified appears on fail only in Telegram and Slack', () => {
  for (const senderAuth of ['fail', 'pass', 'unknown', undefined]) {
    const lead = { ...row, source: 'email', sender_auth: senderAuth };
    const tg = telegramMessage(lead, scored, url).text;
    const sl = slackMessage(lead, scored, url).text;
    assert.equal(tg.includes('sender not verified'), senderAuth === 'fail', `Telegram sender_auth=${senderAuth}`);
    assert.equal(sl.includes('sender not verified'), senderAuth === 'fail', `Slack sender_auth=${senderAuth}`);
  }
});

test('slack: same content and link as Telegram, plain text, no unfurl', () => {
  const m = slackMessage(row, scored, url);
  assert.equal(m.mrkdwn, false);
  assert.equal(m.unfurl_links, false);
  assert.equal(m.unfurl_media, false);
  assert.equal(m.channel, undefined, 'channel is added by the workflow from env');
  for (const s of ['HOT', 'Pat Lee', 'No heat', 'Hi Pat, help is on the way today.', url]) assert.ok(m.text.includes(s), s);
});

test('slack: lead text cannot ping @channel or make links', () => {
  const m = slackMessage({ ...row, name: '<!channel>', message: 'see <https://evil.example|bank> & <@U123>' }, scored, url);
  assert.ok(!m.text.includes('<!channel>'));
  assert.ok(!m.text.includes('<https://'));
  assert.ok(!m.text.includes('<@U123>'));
  assert.ok(m.text.includes('&lt;!channel&gt;'));
  assert.ok(m.text.includes('&amp;'));
});

test('slack: needs_review has no approval link', () => {
  const m = slackMessage(row, review, url);
  assert.match(m.text, /NEEDS REVIEW/);
  assert.ok(!m.text.includes(url));
});

test('reply notice: one short channel message names the lead and has no approval link', () => {
  const note = `Customer added detail <@U123> & ${'x'.repeat(1000)}`;
  const tg = telegramReplyMessage({ id: 7, reply_note: note });
  const sl = slackReplyMessage({ id: 7, reply_note: note });
  assert.ok(tg.text.startsWith('Reply on lead #7:'));
  assert.ok(tg.text.includes('Customer added detail'));
  assert.ok(tg.text.length < 600);
  assert.ok(!tg.text.includes('Approve or reject'));
  assert.ok(sl.text.startsWith('Reply on lead #7:'));
  assert.ok(!sl.text.includes('<@U123>'));
  assert.ok(sl.text.includes('&lt;@U123&gt; &amp;'));
  assert.equal(sl.mrkdwn, false);
});

test('email: reply to an email lead uses Re: and their subject', () => {
  assert.equal(emailFromDraft({ ...row, subject: 'AC noise' }, scored, business).subject, 'Re: AC noise');
  assert.equal(emailFromDraft({ ...row, subject: 'RE: AC noise' }, scored, business).subject, 'RE: AC noise');
  assert.equal(emailFromDraft({ ...row, subject: null }, scored, business).subject, `Re: your request to ${business.name}`);
});
