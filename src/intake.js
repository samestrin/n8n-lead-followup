import { createHash } from 'node:crypto';

// Turns raw web form and missed-call payloads into one lead shape.
// The workflow build turns Node built-in imports into requires for n8n Code nodes.

const MAX_NAME = 100;
const MAX_MESSAGE = 2000;
const E164 = /^\+[1-9]\d{7,14}$/;
// No list, quote or bracket characters: the email node splits recipients on commas.
const EMAIL = /^[^@\s,;"'<>()[\]\\]+@[^@\s,;"'<>()[\]\\]+\.[^@\s,;"'<>()[\]\\]+$/;
const MISSED_STATUSES = ['no-answer', 'busy', 'canceled'];
const CALL_SID = /^CA[0-9a-f]{32}$/i;

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Remove control characters except newline and tab, and Unicode line separators, then trim.
function cleanText(v) {
  if (v === undefined || v === null) return '';
  return String(v).replace(/[\u0000-\u0008\u000B-\u001F\u007F\u0085\u2028\u2029]/g, '').trim();
}

export function normalizePhone(raw) {
  const text = cleanText(raw);
  if (!text) return null;
  // A trailing extension ("ext 5", "x5") is not part of the number.
  const s = text.replace(/\s*(?:extension|ext\.?|x)\s*\d+\s*$/i, '').trim();
  const digits = s.replace(/\D/g, '');
  // A 10-digit number without "+" is a US number.
  const e164 = !s.startsWith('+') && digits.length === 10 ? `+1${digits}` : `+${digits}`;
  return E164.test(e164) ? e164 : undefined;
}

export function normalizeFormLead(body) {
  if (!isObject(body)) return { ok: false, errors: ['body must be an object'] };
  const errors = [];

  const name = cleanText(body.Name);
  if (!name) errors.push('name is required');
  else if (name.length > MAX_NAME) errors.push(`name is longer than ${MAX_NAME} characters`);

  const message = cleanText(body.Message);
  if (!message) errors.push('message is required');
  else if (message.length > MAX_MESSAGE) errors.push(`message is longer than ${MAX_MESSAGE} characters`);

  // Check the raw value so a newline (header injection) is not silently stripped.
  const rawEmail = body.Email === undefined || body.Email === null ? '' : String(body.Email).trim();
  let email = null;
  if (rawEmail) {
    if (!EMAIL.test(rawEmail) || rawEmail.length > 254) errors.push('email is not valid');
    else email = rawEmail.toLowerCase();
  }

  const phone = normalizePhone(body.Phone);
  if (phone === undefined) errors.push('phone is not valid');

  if (!rawEmail && !phone && phone !== undefined) errors.push('give an email or phone for the reply');

  if (errors.length) return { ok: false, errors };
  return { ok: true, lead: { source: 'form', name, email, phone, message, externalId: null } };
}

export function normalizeMissedCall(body) {
  if (!isObject(body)) return { ok: false, errors: ['body must be an object'] };
  const errors = [];

  const sid = cleanText(body.CallSid);
  if (!CALL_SID.test(sid)) errors.push('CallSid is not valid');

  const from = cleanText(body.From);
  if (!E164.test(from)) errors.push('From must be an E.164 phone number');

  if (!MISSED_STATUSES.includes(cleanText(body.CallStatus))) {
    errors.push(`CallStatus must be one of ${MISSED_STATUSES.join(', ')}`);
  }

  const name = cleanText(body.CallerName).slice(0, MAX_NAME) || null;
  const message = cleanText(body.TranscriptionText).slice(0, MAX_MESSAGE) || '(missed call, no voicemail)';

  if (errors.length) return { ok: false, errors };
  return { ok: true, lead: { source: 'missed_call', name, email: null, phone: from, message, externalId: sid } };
}

const MAX_SUBJECT = 200;
// Matches system senders like noreply@, mail-noreply@, noreply-alerts@, donotreply@, mailer-daemon@.
const NO_REPLY_LOCAL = /(^|[._+-])(no[-_]?reply|do[-_]?not[-_]?reply)([._+-]|$)|^(mailer-daemon|postmaster|bounces?)$/i;

// Header value from the IMAP "simple" metadata map ({ 'lowercase-name': 'first value' }).
function headerValue(headers, key) {
  const value = isObject(headers) ? headers[key] : undefined;
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function senderAuthentication(headers, authResultsServer) {
  const value = isObject(headers) && typeof headers['authentication-results'] === 'string'
    ? headers['authentication-results'] : '';
  const trusted = cleanText(authResultsServer).toLowerCase() || 'mx.google.com';
  const authservId = value.split(';', 1)[0].trim().toLowerCase();
  if (authservId !== trusted) return 'unknown';

  let recognized = false;
  for (const clause of value.split(';').slice(1)) {
    const result = clause.match(/^\s*(?:spf|dkim|dmarc)\s*=\s*(pass|fail|none|neutral|softfail|temperror|permerror|policy|bestguesspass)\b/i)?.[1].toLowerCase();
    if (!result) continue;
    recognized = true;
    if (result === 'fail') return 'fail';
  }
  return recognized ? 'pass' : 'unknown';
}

function threadingIds(headers) {
  const ids = [];
  for (const key of ['in-reply-to', 'references']) {
    const value = isObject(headers) && typeof headers[key] === 'string' ? headers[key] : '';
    for (const match of value.matchAll(/<[^<>\s]+>/g)) {
      if (match[0].length <= 300 && !ids.includes(match[0])) ids.push(match[0]);
    }
  }
  return ids;
}

function skipReason(headers, address, business) {
  const auto = headerValue(headers, 'auto-submitted');
  if (auto && auto !== 'no') return `auto-submitted: ${auto}`;
  const precedence = headerValue(headers, 'precedence');
  if (['bulk', 'junk', 'list', 'auto_reply'].includes(precedence)) return `precedence: ${precedence}`;
  if (headerValue(headers, 'x-autoreply') || headerValue(headers, 'x-autorespond')) return 'auto-reply header';
  if (headerValue(headers, 'content-type').startsWith('multipart/report')) return 'bounce report';
  if (NO_REPLY_LOCAL.test(address.split('@')[0])) return `no-reply sender: ${address}`;
  if (business && address === String(business.fromEmail || '').toLowerCase()) return 'sent by the business itself';
  return null;
}

const ENTITIES = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  copy: '\u00A9', reg: '\u00AE', trade: '\u2122', deg: '\u00B0', hellip: '\u2026', bull: '\u2022', middot: '\u00B7',
  ndash: '\u2013', mdash: '\u2014', lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201C', rdquo: '\u201D',
  euro: '\u20AC', pound: '\u00A3', cent: '\u00A2', yen: '\u00A5', times: '\u00D7', divide: '\u00F7',
  szlig: '\u00DF', ntilde: '\u00F1', Ntilde: '\u00D1', ccedil: '\u00E7', Ccedil: '\u00C7',
};
// Accented letters: &eacute; &Uuml; &agrave; and so on.
const ACCENTS = { acute: '\u0301', grave: '\u0300', circ: '\u0302', uml: '\u0308' };

function decodeEntity(entity, name) {
  if (name[0] === '#') {
    const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    if (code > 0x10FFFF || (code >= 0xD800 && code <= 0xDFFF)) return entity;
    return String.fromCodePoint(code);
  }
  if (Object.hasOwn(ENTITIES, name)) return ENTITIES[name];
  const accent = /^([aeiouAEIOU])(acute|grave|circ|uml)$/.exec(name);
  return accent ? (accent[1] + ACCENTS[accent[2]]).normalize('NFC') : entity;
}

function htmlToText(html) {
  return String(html)
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d)>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    // One pass, so "&amp;lt;" becomes "&lt;" and not "<".
    .replace(/&(#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z]+);/g, decodeEntity)
    .replace(/[ \t]+/g, ' ');
}

// First mailbox of an address header ('Name <a@b.c>', '"Last, First" <a@b.c>', 'a@b.c (Name)').
function firstMailbox(value) {
  if (typeof value !== 'string') return null;
  let text = '';
  let comment = '';
  let angle = null;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    // A comma ends the mailbox once it has an address; before that it is part of a decoded name.
    if (c === ',' && (angle !== null || EMAIL.test(text.trim()))) break;
    if (c === '"') {
      for (i++; i < value.length && value[i] !== '"'; i++) {
        if (value[i] === '\\') i++;
        text += value[i] ?? '';
      }
    } else if (c === '(') {
      for (let depth = 1; ++i < value.length;) {
        if (value[i] === '(') depth++;
        else if (value[i] === ')' && --depth === 0) break;
        comment += value[i];
      }
    } else if (c === '<') {
      const end = value.indexOf('>', i);
      angle = value.slice(i + 1, end === -1 ? value.length : end);
      i = end === -1 ? value.length : end;
    } else {
      text += c;
    }
  }
  const tidy = (t) => t.replace(/\s+/g, ' ').trim();
  return angle === null ? { address: tidy(text), name: tidy(comment) } : { address: tidy(angle), name: tidy(text) || tidy(comment) };
}

function validSender(header) {
  const s = firstMailbox(header);
  return s && EMAIL.test(s.address) && s.address.length <= 254 ? s : null;
}

// `mail` is one item of the IMAP trigger with format "simple": decoded `from` and `subject`
// strings, `textPlain` and `textHtml`, and every other header under `metadata`.
export function normalizeEmailLead(mail, business, authResultsServer) {
  if (!isObject(mail)) return { ok: false, errors: ['mail must be an object'] };
  const headers = isObject(mail.metadata) ? mail.metadata : {};

  // Contact-form relays send from noreply@ and put the customer in Reply-To.
  const replyTo = validSender(headers['reply-to']);
  const sender = replyTo || validSender(mail.from);
  if (!sender) return { ok: false, errors: ['sender address is not valid'] };
  const email = sender.address.toLowerCase();

  const reason = skipReason(headers, email, business);
  if (reason) return { ok: false, skip: true, reason };

  const name = cleanText(sender.name).slice(0, MAX_NAME) || null;
  const subject = cleanText(mail.subject).replace(/\s+/g, ' ').slice(0, MAX_SUBJECT) || null;
  const body = cleanText(mail.textPlain) || cleanText(mail.textHtml ? htmlToText(mail.textHtml) : '');
  const full = [subject && `Subject: ${subject}`, body].filter(Boolean).join('\n\n');
  const message = full.slice(0, MAX_MESSAGE) || '(empty email)';
  const externalId = cleanText(headers['message-id']).slice(0, 300) ||
    `email:${createHash('sha256').update(JSON.stringify([email, cleanText(headers.date), subject, body])).digest('hex')}`;

  return { ok: true, lead: { source: 'email', name, email, phone: null, message, externalId, subject, threadingIds: threadingIds(headers), senderAuth: senderAuthentication(headers, authResultsServer) } };
}
