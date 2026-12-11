import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import {
  N8N, poll, leadByEmail, telegramFor, slackFor, approvalUrl, submitForm,
  uid, waitForStack, n8nLogs,
} from './helpers.mjs';

before(waitForStack, { timeout: 240000 });

async function notificationLead(marker) {
  const email = `notify-${uid()}@example.com`;
  const res = await submitForm(`${N8N}/form/lead`, ['Notify Tester', email, '303-555-0142', `Furnace outage ${marker}`]);
  assert.ok(res.ok, `form submit status ${res.status}`);
  const [lead] = await poll(() => {
    const rows = leadByEmail(email);
    return rows[0]?.notify_result && rows;
  }, { what: `notification result for ${email}` });
  return { email, lead, result: JSON.parse(lead.notify_result) };
}

test('AC1: Telegram HTTP failure is recorded and redacted while Slack keeps approval available', async () => {
  const { lead, result } = await notificationLead('STUB_TELEGRAM_FAIL');
  assert.equal(lead.status, 'awaiting_approval');
  assert.equal(result.telegram.ok, false);
  assert.equal(result.slack.ok, true);
  assert.ok(!lead.notify_result.includes('e2e-only'), 'configured Telegram token is not stored');
  const slack = await slackFor(lead.id);
  assert.ok((await submitForm(approvalUrl(slack.body.text.replace(/&amp;/g, '&')), ['Reject'])).ok);
  await poll(() => leadByEmail(lead.email)[0]?.decision === 'reject', { what: 'Slack approval after Telegram failure' });
});

test('AC1: Slack HTTP 200 ok false is recorded while Telegram keeps approval available', async () => {
  const { lead, result } = await notificationLead('STUB_SLACK_OK_FALSE');
  assert.equal(lead.status, 'awaiting_approval');
  assert.equal(result.telegram.ok, true);
  assert.deepEqual(result.slack, { ok: false, error: 'not_in_channel' });
  const telegram = await telegramFor(lead.id);
  assert.ok((await submitForm(approvalUrl(telegram.body.text), ['Reject'])).ok);
  await poll(() => leadByEmail(lead.email)[0]?.decision === 'reject', { what: 'Telegram approval after Slack failure' });
});

test('AC1: both channels failing forces needs_review and logs the redacted lead alert', async () => {
  const { lead, result } = await notificationLead('STUB_TELEGRAM_FAIL STUB_SLACK_OK_FALSE');
  assert.equal(lead.status, 'needs_review');
  assert.equal(result.telegram.ok, false);
  assert.equal(result.slack.ok, false);
  assert.ok(!lead.notify_result.includes('e2e-only'));
  const alert = await poll(() => n8nLogs().split('\n').find((line) => line.includes(`Approval notifications failed for lead #${lead.id}`)), { what: 'lead-numbered notification failure log' });
  assert.ok(!alert.includes('e2e-only'), 'the complete alert line is redacted');
});
