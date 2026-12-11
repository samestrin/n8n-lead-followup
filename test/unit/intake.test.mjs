import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeFormLead, normalizeMissedCall } from '../../src/intake.js';

// n8n Form Trigger output uses the field labels as keys.
const form = (o = {}) => ({
  Name: 'Pat Lee',
  Email: 'Pat@Example.com ',
  Phone: '(303) 555-0142',
  Message: 'Furnace is blowing cold air.',
  submittedAt: '2026-12-03T10:00:00-07:00',
  formMode: 'production',
  ...o,
});

test('form: good input becomes one clean lead', () => {
  const r = normalizeFormLead(form());
  assert.equal(r.ok, true);
  assert.deepEqual(r.lead, {
    source: 'form',
    name: 'Pat Lee',
    email: 'pat@example.com',
    phone: '+13035550142',
    message: 'Furnace is blowing cold air.',
    externalId: null,
  });
});

test('form: email only or phone only is fine', () => {
  assert.equal(normalizeFormLead(form({ Phone: '' })).ok, true);
  const r = normalizeFormLead(form({ Email: '' }));
  assert.equal(r.ok, true);
  assert.equal(r.lead.email, null);
});

test('form: needs at least one way to reply', () => {
  const r = normalizeFormLead(form({ Email: '', Phone: '' }));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /email or phone/.test(e)));
});

test('form: name and message are required', () => {
  const r = normalizeFormLead(form({ Name: '  ', Message: undefined }));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /name/.test(e)));
  assert.ok(r.errors.some((e) => /message/.test(e)));
});

test('form: bad email and bad phone are rejected', () => {
  const r = normalizeFormLead(form({ Email: 'not-an-email', Phone: '12' }));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /email/.test(e)));
  assert.ok(r.errors.some((e) => /phone/.test(e)));
});

test('form: phone formats normalize to E.164', () => {
  assert.equal(normalizeFormLead(form({ Phone: '303.555.0142' })).lead.phone, '+13035550142');
  assert.equal(normalizeFormLead(form({ Phone: '1-303-555-0142' })).lead.phone, '+13035550142');
  assert.equal(normalizeFormLead(form({ Phone: '+44 20 7946 0958' })).lead.phone, '+442079460958');
});

test('form: a phone extension is not joined to the number', () => {
  assert.equal(normalizeFormLead(form({ Phone: '303-555-0100 ext 5' })).lead.phone, '+13035550100');
  assert.equal(normalizeFormLead(form({ Phone: '303-555-0100 Ext. 25' })).lead.phone, '+13035550100');
  assert.equal(normalizeFormLead(form({ Phone: '(303) 555-0100 x5' })).lead.phone, '+13035550100');
  assert.equal(normalizeFormLead(form({ Phone: '+1 303 555 0100 X 123' })).lead.phone, '+13035550100');
  assert.equal(normalizeFormLead(form({ Phone: '303-555-0100 extension 7' })).lead.phone, '+13035550100');
  assert.equal(normalizeFormLead(form({ Phone: 'ext 5' })).ok, false, 'an extension alone is not a phone');
  assert.equal(normalizeFormLead(form({ Phone: 'call or text 303-555-0100' })).lead.phone, '+13035550100');
  assert.equal(normalizeFormLead(form({ Phone: 'Text: 303-555-0100 x 9' })).lead.phone, '+13035550100');
});

test('form: Unicode line separators are removed', () => {
  const r = normalizeFormLead(form({ Name: 'Pat\u2028 Lee', Message: 'a\u2029b\u0085c\nd' }));
  assert.equal(r.lead.name, 'Pat Lee');
  assert.equal(r.lead.message, 'abc\nd');
});

test('form: too long fields are rejected', () => {
  const r = normalizeFormLead(form({ Name: 'x'.repeat(101), Message: 'y'.repeat(2001) }));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /name/.test(e)));
  assert.ok(r.errors.some((e) => /message/.test(e)));
});

test('form: control characters are removed, newlines kept', () => {
  const r = normalizeFormLead(form({ Name: 'Pat\u0000 Lee', Message: 'line1\nline2\u0007' }));
  assert.equal(r.lead.name, 'Pat Lee');
  assert.equal(r.lead.message, 'line1\nline2');
});

test('form: header injection in email is rejected', () => {
  const r = normalizeFormLead(form({ Email: 'a@b.com\nBcc: x@y.com' }));
  assert.equal(r.ok, false);
});

test('form: email with list or quote characters is rejected (no extra recipients)', () => {
  for (const e of ['a,b@c.com', 'a;b@c.com', '"a"@c.com', '<a@c.com>', 'a@c.com,', 'a(b)@c.com']) {
    assert.equal(normalizeFormLead(form({ Email: e })).ok, false, e);
  }
});

test('form and call: non-object body is rejected', () => {
  for (const bad of [null, undefined, 'x', 42, []]) {
    assert.equal(normalizeFormLead(bad).ok, false);
    assert.equal(normalizeMissedCall(bad).ok, false);
  }
});

const call = (o = {}) => ({
  CallSid: 'CA0123456789abcdef0123456789abcdef',
  From: '+13035550199',
  To: '+17205550100',
  CallStatus: 'no-answer',
  ...o,
});

test('call: missed call becomes a phone lead', () => {
  const r = normalizeMissedCall(call({ CallerName: 'SMITH JO', TranscriptionText: 'AC died, 95 degrees in here' }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.lead, {
    source: 'missed_call',
    name: 'SMITH JO',
    email: null,
    phone: '+13035550199',
    message: 'AC died, 95 degrees in here',
    externalId: 'CA0123456789abcdef0123456789abcdef',
  });
});

test('call: no name and no voicemail still makes a lead', () => {
  const r = normalizeMissedCall(call());
  assert.equal(r.ok, true);
  assert.equal(r.lead.name, null);
  assert.equal(r.lead.message, '(missed call, no voicemail)');
});

test('call: busy and canceled count as missed', () => {
  assert.equal(normalizeMissedCall(call({ CallStatus: 'busy' })).ok, true);
  assert.equal(normalizeMissedCall(call({ CallStatus: 'canceled' })).ok, true);
});

test('call: an answered call is not a lead', () => {
  const r = normalizeMissedCall(call({ CallStatus: 'completed' }));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /CallStatus/.test(e)));
});

test('call: bad From and bad CallSid are rejected', () => {
  const r = normalizeMissedCall(call({ From: 'anonymous', CallSid: 'nope' }));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /From/.test(e)));
  assert.ok(r.errors.some((e) => /CallSid/.test(e)));
});
