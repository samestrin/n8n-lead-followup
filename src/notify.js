// Builds the Telegram and Slack approval messages and the outgoing email.
// No imports: this file is also copied into an n8n Code node.

export const TELEGRAM_MAX = 4096;

const SOURCE_LABEL = { form: 'web form', missed_call: 'missed call', email: 'email' };

function cut(s, max) {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

// Plain-text approval message shared by Telegram and Slack.
function approvalText(lead, result, formUrl) {
  const contact = [lead.email, lead.phone].filter(Boolean).join(' / ') || '(no contact)';
  const head = [
    result.status === 'scored'
      ? `New lead #${lead.id}: ${result.priority.toUpperCase()}`
      : `New lead #${lead.id}: NEEDS REVIEW`,
    `From: ${lead.name || '(no name)'} (${SOURCE_LABEL[lead.source] || lead.source})`,
    `Contact: ${contact}`,
    ...(lead.sender_auth === 'fail' ? ['Sender: sender not verified'] : []),
  ];

  let tail;
  if (result.status === 'scored') {
    tail = [`Why: ${result.reason}`, '', 'Draft reply:', cut(result.draft, 2000), '', `Approve or reject: ${formUrl}`];
  } else {
    tail = [`The AI could not score this lead (${result.error || 'unknown error'}).`, 'Follow up by hand.'];
  }

  // The lead message gets whatever room is left, so the link is never cut off.
  const join = (message) => [...head, '', 'Message:', message, '', ...tail].join('\n');
  const room = Math.max(0, TELEGRAM_MAX - join('').length);
  return join(cut(lead.message || '', room));
}

// Plain text only (no parse_mode), so lead text cannot add formatting or links.
export function telegramMessage(lead, result, formUrl) {
  return { text: approvalText(lead, result, formUrl), link_preview_options: { is_disabled: true } };
}

function slackText(text) {
  return {
    text: text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    mrkdwn: false,
    unfurl_links: false,
    unfurl_media: false,
  };
}

// Slack still reads <...> as links and mentions in plain text, so escape & < >.
export function slackMessage(lead, result, formUrl) {
  return slackText(approvalText(lead, result, formUrl));
}

export function noteMessages(text) {
  return {
    telegram: { text, link_preview_options: { is_disabled: true } },
    slack: slackText(text),
  };
}

// Short note for a lead whose approval wait ran out with no decision.
export function expiredNote(lead) {
  const contact = [lead.email, lead.phone].filter(Boolean).join(' / ') || '(no contact)';
  return `Lead #${lead.id}: approval expired with no decision. No reply was sent.\n`
    + `From: ${lead.name || '(no name)'}, ${contact}. Follow up by hand.`;
}

// Short note for an approved lead whose reply email could not be sent.
// The reason is already redacted.
export function sendFailedNote(lead, reason) {
  return `Lead #${lead.id}: the approved reply could not be sent (${cut(reason || 'unknown error', 500)}).\n`
    + `To: ${lead.email}. Send it by hand or fix the mail settings.`;
}

export function checkDelivery(channel, response) {
  if (response?.skipped) return { ok: null, skipped: true };
  const body = response?.body && typeof response.body === 'object' ? response.body : response;
  if (body?.ok === true) return { ok: true };

  const responseError = typeof response?.error === 'string' ? response.error : response?.error?.message;
  const bodyError = typeof body?.error === 'string' ? body.error : body?.error?.message;
  const error = body?.description || bodyError || responseError
    || `${channel} delivery failed${response?.statusCode ? ` (HTTP ${response.statusCode})` : ''}`;
  return { ok: false, error };
}

export function summarizeDelivery(deliveries) {
  return {
    notifyResult: JSON.stringify(deliveries),
    delivered: Object.values(deliveries).some((delivery) => delivery.ok === true),
  };
}

function replyText(lead) {
  return `Reply on lead #${lead.id}:\n\n${cut(lead.reply_note || '', 500)}`;
}

export function telegramReplyMessage(lead) {
  return { text: replyText(lead), link_preview_options: { is_disabled: true } };
}

export function slackReplyMessage(lead) {
  const text = replyText(lead)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return { text, mrkdwn: false, unfurl_links: false, unfurl_media: false };
}

export function emailFromDraft(lead, result, business) {
  if (!lead.email) return null;
  const subject = lead.subject
    ? (/^re:/i.test(lead.subject) ? lead.subject : `Re: ${lead.subject}`)
    : `Re: your request to ${business.name}`;
  return {
    to: lead.email,
    from: `"${business.name}" <${business.fromEmail}>`,
    subject,
    text: result.draft,
    ...(/^<[^<>\s]+@[^<>\s]+>$/.test(lead.external_id || '')
      ? { inReplyTo: lead.external_id, references: lead.external_id }
      : {}),
  };
}
