import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeEmailLead } from '../../src/intake.js';

const business = { fromEmail: 'service@summitridge.example' };

// Shape of the n8n IMAP trigger output with format "simple": address headers are
// decoded strings, every other header is under metadata (lowercase name, first value).
const mail = (o = {}) => ({
  from: 'Kim Nguyen <Kim.Nguyen@Example.com>',
  to: 'leads@local',
  subject: 'AC making a grinding noise',
  textPlain: 'Hi, our AC makes a grinding noise.\nWe are in Boulder.\n',
  textHtml: '<p>Hi, our AC makes a grinding noise.</p>',
  metadata: { 'message-id': '<abc123@mail.example.com>', 'content-type': 'text/plain; charset=utf-8' },
  attributes: { uid: 1 },
  ...o,
});
const meta = (m) => ({ metadata: { ...mail().metadata, ...m } });

test('email: good mail becomes an email lead', () => {
  const r = normalizeEmailLead(mail(), business);
  assert.equal(r.ok, true);
  assert.deepEqual(r.lead, {
    source: 'email',
    name: 'Kim Nguyen',
    email: 'kim.nguyen@example.com',
    phone: null,
    message: 'Subject: AC making a grinding noise\n\nHi, our AC makes a grinding noise.\nWe are in Boulder.',
    externalId: '<abc123@mail.example.com>',
    subject: 'AC making a grinding noise',
    threadingIds: [],
    senderAuth: 'unknown',
  });
});

test('email: trusted Authentication-Results records pass and fail', () => {
  const auth = (value, server) => normalizeEmailLead(mail(meta({ 'authentication-results': value })), business, server).lead.senderAuth;
  assert.equal(auth('mx.google.com; spf=pass smtp.mailfrom=example.com; dkim=pass header.i=@example.com; dmarc=pass header.from=example.com'), 'pass');
  assert.equal(auth('mx.google.com; spf=pass; dkim=fail; dmarc=pass'), 'fail');
  assert.equal(auth('mx.google.com; spf=neutral'), 'pass');
  assert.equal(auth('MX.GOOGLE.COM; DMARC=PASS'), 'pass');
  assert.equal(auth('mail.example; spf=fail', 'mail.example'), 'fail');
  assert.equal(auth('mx.google.com; spf=pass', 'mail.example'), 'unknown');
});

test('email: missing, forged and unrecognized Authentication-Results are unknown', () => {
  const auth = (value) => normalizeEmailLead(mail(meta({ 'authentication-results': value })), business).lead.senderAuth;
  assert.equal(normalizeEmailLead(mail(), business).lead.senderAuth, 'unknown');
  assert.equal(auth('attacker.example; spf=pass'), 'unknown');
  assert.equal(auth('attacker.example; spf=fail; mx.google.com; dkim=pass'), 'unknown', 'a forged extra header is not trusted');
  assert.equal(auth('mx.google.com; arc=pass'), 'unknown');
  assert.equal(auth('mx.google.com; spf=bogus'), 'unknown');
  assert.equal(auth('mx.google.com'), 'unknown');
});

test('email: no text part falls back to the HTML with tags removed', () => {
  const r = normalizeEmailLead(mail({ textPlain: '', textHtml: '<div>Furnace <b>out</b></div><script>x()</script>' }), business);
  assert.equal(r.ok, true);
  assert.match(r.lead.message, /Furnace out/);
  assert.ok(!r.lead.message.includes('<'));
  assert.ok(!r.lead.message.includes('x()'));
});

test('email: HTML fallback decodes named and numeric entities', () => {
  const html = '<p>Tom &amp; Jerry&#39;s caf&eacute; &lt;3 &quot;hot&quot; &#x27;now&#x27; &#8212; &nbsp;ok</p>';
  const r = normalizeEmailLead(mail({ textPlain: '', textHtml: html }), business);
  assert.equal(r.ok, true);
  assert.match(r.lead.message, /Tom & Jerry's café <3 "hot" 'now' \u2014 ok/);
  assert.doesNotMatch(r.lead.message, /&(amp|#39|eacute|lt|quot|#x27|#8212|nbsp);/);
});

test('email: HTML fallback decodes entities once and leaves unknown or invalid ones', () => {
  const html = '<p>&amp;lt; &bogus; &#xD800; &#1114112; &#x2028;x&#0;y</p>';
  const r = normalizeEmailLead(mail({ textPlain: '', textHtml: html }), business);
  assert.match(r.lead.message, /&lt; &bogus; &#xD800; &#1114112; xy/);
});

test('email: missing name, subject and body still make a lead', () => {
  const r = normalizeEmailLead(mail({ from: 'a@b.co', subject: undefined, textPlain: undefined, textHtml: '' }), business);
  assert.equal(r.ok, true);
  assert.equal(r.lead.name, null);
  assert.equal(r.lead.subject, null);
  assert.equal(r.lead.message, '(empty email)');
});

test('email: long body is cut, not rejected', () => {
  const r = normalizeEmailLead(mail({ textPlain: 'x'.repeat(5000) }), business);
  assert.equal(r.ok, true);
  assert.ok(r.lead.message.length <= 2000);
});

test('email: subject newlines are flattened (no header injection in the reply)', () => {
  const r = normalizeEmailLead(mail({ subject: 'Hello\r\nBcc: x@y.com' }), business);
  assert.equal(r.lead.subject, 'Hello Bcc: x@y.com');
});

test('email: bad or missing sender is an error', () => {
  for (const from of [undefined, '', {}, 'Kim', 'not an email', '<not an email>', 'Kim <a,b@c.com>', 'a@b.co <>']) {
    const r = normalizeEmailLead(mail({ from }), business);
    assert.equal(r.ok, false, JSON.stringify(from));
    assert.ok(r.errors.some((e) => /sender/.test(e)));
  }
  assert.equal(normalizeEmailLead(null, business).ok, false);
});

for (const [label, o] of [
  ['auto-reply header', meta({ 'auto-submitted': 'auto-replied' })],
  ['auto-generated header', meta({ 'auto-submitted': 'auto-generated' })],
  ['precedence bulk', meta({ precedence: 'bulk' })],
  ['precedence auto_reply', meta({ precedence: 'auto_reply' })],
  ['x-autoreply', meta({ 'x-autoreply': 'yes' })],
  ['bounce report', meta({ 'content-type': 'multipart/report; report-type=delivery-status' })],
  ['mailer-daemon', { from: 'Mail Delivery System <MAILER-DAEMON@mx.example.com>' }],
  ['postmaster', { from: 'postmaster@example.com' }],
  ['noreply', { from: 'noreply@shop.example' }],
  ['no-reply', { from: 'no-reply@shop.example' }],
  ['do-not-reply', { from: 'do-not-reply@shop.example' }],
  ['own address', { from: 'Summit Ridge <Service@SummitRidge.example>' }],
]) {
  test(`email: ${label} is skipped`, () => {
    const r = normalizeEmailLead(mail(o), business);
    assert.equal(r.ok, false);
    assert.equal(r.skip, true);
    assert.ok(r.reason);
  });
}

test('email: Auto-Submitted: no is a normal mail', () => {
  assert.equal(normalizeEmailLead(mail(meta({ 'auto-submitted': 'no' })), business).ok, true);
});

test('email: a sender whose name only contains "noreply" text in the domain is fine', () => {
  assert.equal(normalizeEmailLead(mail({ from: 'pat@noreplyhvac.example' }), business).ok, true);
});

test('email: Reply-To from a contact-form relay is the lead address', () => {
  const r = normalizeEmailLead(mail({
    from: 'Website Form <noreply@wpforms.example>',
    ...meta({ 'reply-to': 'Dana Reyes <Dana.Reyes@Example.org>' }),
  }), business);
  assert.equal(r.ok, true);
  assert.equal(r.lead.email, 'dana.reyes@example.org');
  assert.equal(r.lead.name, 'Dana Reyes');
});

test('email: a bad Reply-To falls back to From', () => {
  const r = normalizeEmailLead(mail(meta({ 'reply-to': 'not valid' })), business);
  assert.equal(r.ok, true);
  assert.equal(r.lead.email, 'kim.nguyen@example.com');
});

test('email: Reply-To pointing at a no-reply or own address is still skipped', () => {
  assert.equal(normalizeEmailLead(mail(meta({ 'reply-to': 'no-reply@x.example' })), business).skip, true);
  assert.equal(normalizeEmailLead(mail(meta({ 'reply-to': business.fromEmail })), business).skip, true);
});

for (const address of ['mail-noreply@google.com', 'notifications-noreply@linkedin.example', 'noreply-alerts@bank.example', 'donotreply@x.example', 'no_reply@x.example']) {
  test(`email: system sender ${address} is skipped`, () => {
    const r = normalizeEmailLead(mail({ from: address }), business);
    assert.equal(r.skip, true, address);
  });
}

for (const [from, address, name] of [
  ['kim@example.com', 'kim@example.com', null],
  ['<kim@example.com>', 'kim@example.com', null],
  ['Kim <kim@example.com>', 'kim@example.com', 'Kim'],
  ['"Nguyen, Kim" <kim@example.com>', 'kim@example.com', 'Nguyen, Kim'],
  ['"Kim \\"KN\\" Nguyen" <kim@example.com>', 'kim@example.com', 'Kim "KN" Nguyen'],
  ['kim@example.com (Kim Nguyen)', 'kim@example.com', 'Kim Nguyen'],
  ['  Kim   <kim@example.com>  ', 'kim@example.com', 'Kim'],
  ['Kim <kim@example.com>, Pat <pat@example.com>', 'kim@example.com', 'Kim'],
  ['"Pat, <pat@example.com>" <kim@example.com>', 'kim@example.com', 'Pat, <pat@example.com>'],
  // n8n decodes =?UTF-8?Q?M=C3=BCller,_J=C3=B6rg?= into a name with a bare comma.
  ['Müller, Jörg <kim@example.com>', 'kim@example.com', 'Müller, Jörg'],
  ['kim@example.com, Pat <pat@example.com>', 'kim@example.com', null],
]) {
  test(`email: From header ${JSON.stringify(from)} gives ${address}`, () => {
    const r = normalizeEmailLead(mail({ from }), business);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.lead.email, address);
    assert.equal(r.lead.name, name);
  });
}

test('email: In-Reply-To and every References Message-ID are returned intact and deduplicated', () => {
  const r = normalizeEmailLead(mail(meta({
    'in-reply-to': ' <Reply-One@Example.COM> ',
    references: '<original@example.com> <Reply-Two@Example.COM> <Reply-One@Example.COM>',
  })), business);
  assert.equal(r.ok, true);
  assert.deepEqual(r.lead.threadingIds, [
    '<Reply-One@Example.COM>', '<original@example.com>', '<Reply-Two@Example.COM>',
  ]);
});

test('email: no threading headers means no reply candidates, even for the same subject and sender', () => {
  const r = normalizeEmailLead(mail(meta({ 'in-reply-to': '', references: '' })), business);
  assert.equal(r.ok, true);
  assert.deepEqual(r.lead.threadingIds, []);
  assert.equal(r.lead.subject, 'AC making a grinding noise');
});

test('email: malformed threading text does not produce a bare candidate', () => {
  const r = normalizeEmailLead(mail(meta({ 'in-reply-to': 'not-a-message-id' })), business);
  assert.deepEqual(r.lead.threadingIds, []);
});

test('email: Message-ID comes from the headers', () => {
  assert.equal(normalizeEmailLead(mail(meta({ 'message-id': ' <x9@mail.example> ' })), business).lead.externalId, '<x9@mail.example>');
  assert.equal(normalizeEmailLead(mail({ metadata: undefined }), business).ok, true);
});

test('email: mail without Message-ID gets the same fallback ID on every fetch', () => {
  const withoutMessageId = (o = {}) => mail({
    ...o,
    metadata: { date: 'Mon, 8 Dec 2026 10:00:00 +0000', ...o.metadata },
  });
  const first = normalizeEmailLead(withoutMessageId(), business);
  const repeated = normalizeEmailLead(withoutMessageId(), business);
  assert.match(first.lead.externalId, /^email:[0-9a-f]{64}$/);
  assert.equal(repeated.lead.externalId, first.lead.externalId);

  for (const change of [
    { from: 'Pat <pat@example.com>' },
    { metadata: { date: 'Tue, 9 Dec 2026 10:00:00 +0000' } },
    { subject: 'Furnace is out' },
    { textPlain: 'A different body' },
  ]) {
    assert.notEqual(normalizeEmailLead(withoutMessageId(change), business).lead.externalId, first.lead.externalId);
  }

  const withMessageId = withoutMessageId({ metadata: { 'message-id': '<real@mail.example>' } });
  assert.equal(normalizeEmailLead(withMessageId, business).lead.externalId, '<real@mail.example>');
});

test('email: a header value that holds a colon is read whole', () => {
  const r = normalizeEmailLead(mail(meta({ 'auto-submitted': 'auto-replied; owner: kim' })), business);
  assert.equal(r.skip, true);
  assert.equal(r.reason, 'auto-submitted: auto-replied; owner: kim');
});

test('email: the "resolved" format shape is not read any more', () => {
  const resolved = {
    from: { value: [{ address: 'kim@example.com', name: 'Kim' }] },
    text: 'AC out', messageId: '<m1@x>', headers: {},
  };
  assert.equal(normalizeEmailLead(resolved, business).ok, false);
});
