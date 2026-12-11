import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { buildWorkflow, stripExports } from '../../src/build.js';
import { loadBusiness } from '../../src/config.js';

const root = new URL('../../', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');
const template = JSON.parse(read('workflows/src/lead-followup.json'));
const sources = Object.fromEntries(['intake.js', 'ai.js', 'notify.js', 'redact.js'].map((f) => [f, read(`src/${f}`)]));
const business = loadBusiness();
const nodeRequire = createRequire(import.meta.url);
const built = buildWorkflow(template, sources, business);
const codeNodes = built.nodes.filter((n) => n.type === 'n8n-nodes-base.code');
const node = (name) => {
  const n = built.nodes.find((x) => x.name === name);
  assert.ok(n, `no node named ${name}`);
  return n;
};

test('stripExports removes only leading export keywords', () => {
  assert.equal(stripExports('export function a() {}\nexport const b = 1;\nconst s = "export x";'),
    'function a() {}\nconst b = 1;\nconst s = "export x";');
});

test('build: unknown include fails loudly', () => {
  const bad = { ...template, nodes: [{ type: 'n8n-nodes-base.code', name: 'x', parameters: { jsCode: '//@include nope.js' } }] };
  assert.throws(() => buildWorkflow(bad, sources, business), /nope\.js/);
});

test('build: fixed id, active, and the dist file is up to date', () => {
  assert.equal(built.id, 'leadFollowup0001');
  assert.equal(built.active, true);
  assert.equal(read('workflows/dist/lead-followup.json'), JSON.stringify(built, null, 2) + '\n',
    'run npm run build');
});

test('build: every Code node has its includes filled and is valid JS', () => {
  assert.ok(codeNodes.length >= 5);
  for (const n of codeNodes) {
    const code = n.parameters.jsCode;
    assert.ok(!code.includes('//@include'), `${n.name} still has an include marker`);
    assert.ok(!/^export /m.test(code), `${n.name} has an export`);
    assert.doesNotThrow(() => new Function('$input', '$', '$execution', code), `${n.name} does not parse`);
  }
});

test('build: no secrets in the workflow', () => {
  const text = JSON.stringify(built);
  assert.ok(!/\d{8,10}:[A-Za-z0-9_-]{30,}/.test(text), 'looks like a Telegram token');
  assert.ok(!/Bearer [A-Za-z0-9_-]{10,}/.test(text), 'looks like a literal API key');
  assert.ok(text.includes('$env.LLM_API_KEY'));
  assert.ok(text.includes('$env.TELEGRAM_BOT_TOKEN'));
  assert.ok(text.includes('$env.TELEGRAM_CHAT_ID'));
});

test('build: entry points and credentials are wired', () => {
  assert.equal(node('Web form').parameters.options.path, 'lead');
  assert.equal(node('Missed call webhook').parameters.path, 'missed-call');
  assert.equal(node('Missed call webhook').parameters.httpMethod, 'POST');
  assert.equal(node('Missed call webhook').parameters.authentication, 'basicAuth');
  assert.equal(node('Missed call webhook').credentials?.httpBasicAuth?.id, 'callAuth0001');
  assert.equal(node('Wait for approval').parameters.resume, 'form');
  for (const n of built.nodes.filter((x) => x.type === 'n8n-nodes-base.postgres')) {
    assert.equal(n.credentials?.postgres?.id, 'pgLeads0001', n.name);
  }
  assert.equal(node('Send email').type, 'n8n-nodes-base.code');
  assert.match(node('Send email').parameters.jsCode, /require\('nodemailer'\)/);
  assert.match(node('Mark sent').parameters.query, /INSERT INTO demo\.lead_replies/);
  assert.equal(node('Mark sent').parameters.options.queryReplacement,
    "={{ [$('Send email').first().json.id, $('Send email').first().json.messageId] }}");
  assert.match(node('Find replied-to reply').parameters.query, /demo\.lead_replies/);
  assert.match(node('Find replied-to reply').parameters.query, /jsonb_array_elements_text/);
  const appendReply = node('Append reply note').parameters.query;
  assert.match(appendReply, /SET notes =/);
  assert.match(appendReply, /4000/, 'accumulated notes have an explicit length cap');
  assert.match(appendReply, /RETURNING[\s\S]*\bstatus\b/, 'the notification path keeps the lead status');
  assert.deepEqual(built.connections['Reply to a reply?'].main[0], [{ node: 'Append reply note', type: 'main', index: 0 }]);
  assert.deepEqual(built.connections['Reply to a reply?'].main[1], [{ node: 'Save email lead', type: 'main', index: 0 }]);
});

test('build: a re-fetched reply mail appends no second note and sends no second notice', () => {
  const sql = read('db/init.sql');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS demo\.reply_mail \(\s*external_id\s+TEXT PRIMARY KEY/,
    'handled reply mail is recorded by external_id, safe to run on every start');
  const appendReply = node('Append reply note');
  // The note is written only when this mail's external_id is new, in the same statement,
  // so a repeat returns no row.
  assert.match(appendReply.parameters.query,
    /^WITH handled AS \(INSERT INTO demo\.reply_mail \(external_id, lead_id\) VALUES \(\$3, \$1\) ON CONFLICT \(external_id\) DO NOTHING RETURNING lead_id\) UPDATE demo\.leads SET notes = [\s\S]* FROM handled WHERE id = handled\.lead_id RETURNING /);
  assert.equal(appendReply.parameters.options.queryReplacement,
    "={{ [$json.reply.lead_id, $('From email workflow').first().json.row.message, $('From email workflow').first().json.row.external_id] }}");
  assert.notEqual(appendReply.alwaysOutputData, true, 'a repeat must output nothing');
  // n8n's Postgres node still emits an item when a query returns no rows; only a real note goes on.
  assert.deepEqual(built.connections['Append reply note'].main, [[{ node: 'Reply note added?', type: 'main', index: 0 }]]);
  const gate = node('Reply note added?');
  assert.equal(gate.type, 'n8n-nodes-base.if');
  assert.equal(gate.parameters.conditions.conditions[0].leftValue, '={{ !!$json.reply_note }}');
  assert.deepEqual(built.connections['Reply note added?'].main, [[{ node: 'Telegram message', type: 'main', index: 0 }]]);
});

test('build: a deduped lead save (no row) stops before the AI and the channels', () => {
  // ON CONFLICT DO NOTHING returns no row, but n8n's Postgres node still emits an item.
  for (const name of ['Save form lead', 'Save call lead', 'Save email lead']) {
    assert.deepEqual(built.connections[name].main, [[{ node: 'Lead saved?', type: 'main', index: 0 }]], name);
  }
  const gate = node('Lead saved?');
  assert.equal(gate.type, 'n8n-nodes-base.if');
  assert.equal(gate.parameters.conditions.conditions[0].leftValue, '={{ !!$json.id }}');
  assert.deepEqual(built.connections['Lead saved?'].main, [[{ node: 'Build prompt', type: 'main', index: 0 }]]);
});

test('build: approval notifications use one checked path and persist its result', () => {
  for (const name of ['Send Telegram', 'Send Slack']) {
    assert.equal(node(name).onError, 'continueRegularOutput', `${name} must continue so its result can be checked`);
    assert.equal(node(name).parameters.options.includeResponseHeadersAndStatus, true);
  }
  assert.equal(node('Save notification result').parameters.query.includes('notify_result = $2'), true);
  assert.equal(built.connections['Send Telegram'].main[0][0].node, 'Check Telegram');
  assert.equal(built.connections['Send Slack'].main[0][0].node, 'Record notification');
  assert.equal(built.connections['Slack configured?'].main[1][0].node, 'Skip Slack');
  assert.equal(built.connections['Save notification result'].main[0][0].node, 'Notification delivered?');
  assert.equal(built.connections['Notification delivered?'].main[0][0].node, 'Scored?');
  assert.equal(built.connections['Notification delivered?'].main[1][0].node, 'Log notification failure');
  assert.equal(node('Log notification failure').type, 'n8n-nodes-base.stopAndError');
  assert.match(node('Log notification failure').parameters.errorMessage, /Record notification.*alert/);
});

test('build: every connection points at a real node', () => {
  const names = new Set(built.nodes.map((n) => n.name));
  for (const [from, outs] of Object.entries(built.connections)) {
    assert.ok(names.has(from), from);
    for (const branch of outs.main) for (const c of branch) assert.ok(names.has(c.node), `${from} -> ${c.node}`);
  }
});

// Run the injected Code node code with fake n8n helpers.
function run(name, { input = [], nodes = {}, execution = {}, env = {}, require = nodeRequire } = {}) {
  const items = input.map((json) => ({ json }));
  const $input = { all: () => items, first: () => items[0] };
  const $ = (n) => ({ first: () => ({ json: nodes[n] }), all: () => [{ json: nodes[n] }] });
  return new Function('$input', '$', '$execution', '$env', 'require', node(name).parameters.jsCode)($input, $, execution, env, require);
}

test('code: Normalize form passes a good lead as a flat row', () => {
  const out = run('Normalize form', { input: [{ Name: 'Pat', Email: 'p@x.com', Message: 'help' }] });
  assert.equal(out[0].json.ok, true);
  assert.equal(out[0].json.row.source, 'form');
  assert.equal(out[0].json.row.external_id, null);
});

test('code: Normalize call reads the webhook body', () => {
  const out = run('Normalize call', { input: [{ body: { CallSid: 'CA' + 'a'.repeat(32), From: '+13035550199', CallStatus: 'busy' } }] });
  assert.equal(out[0].json.ok, true);
  assert.equal(out[0].json.row.phone, '+13035550199');
  const bad = run('Normalize call', { input: [{ body: {} }] });
  assert.equal(bad[0].json.ok, false);
  assert.ok(bad[0].json.errors.length > 0);
});

test('code: Build prompt makes chat messages and keeps parser inputs for the saved row', () => {
  const out = run('Build prompt', { input: [{ id: 3, source: 'form', name: 'Pat', email: null, phone: '+13035550199', message: 'help' }] });
  assert.equal(out[0].json.id, 3);
  assert.equal(out[0].json.channel, 'sms');
  assert.equal(out[0].json.leadMessage, 'help');
  assert.equal(out[0].json.messages.length, 2);
  assert.ok(out[0].json.messages[0].content.includes(business.name));
});

test('code: Parse AI reply turns bad HTTP output into needs_review', () => {
  const nodes = { 'Build prompt': { id: 3 } };
  const ok = run('Parse AI reply', { nodes, input: [{ choices: [{ message: { content: '{"priority":"warm","reason":"r","draft":"d"}' } }] }] });
  assert.deepEqual(ok[0].json, { id: 3, status: 'awaiting_approval', priority: 'warm', reason: 'r', draft: 'd' });
  const bad = run('Parse AI reply', { nodes, input: [{ error: { message: 'timeout' } }] });
  assert.equal(bad[0].json.status, 'needs_review');
  assert.equal(bad[0].json.priority, null);
  assert.equal(bad[0].json.error, 'LLM error: timeout');
});

test('code: Parse AI reply applies the SMS cap and safety repair to Build prompt inputs', () => {
  const reply = (draft) => [{ choices: [{ message: { content: JSON.stringify({ priority: 'hot', reason: 'r', draft }) } }] }];
  const sms = run('Parse AI reply', {
    nodes: { 'Build prompt': { id: 3, channel: 'sms', leadMessage: 'No heat' } },
    input: reply('x'.repeat(301)),
  });
  assert.equal(sms[0].json.status, 'needs_review');
  assert.match(sms[0].json.error, /SMS draft.*300/i);

  const safety = run('Parse AI reply', {
    nodes: { 'Build prompt': { id: 4, channel: 'email', leadMessage: 'My furnace is smoking' } },
    input: reply('Thanks for reaching out.'),
  });
  assert.equal(safety[0].json.draft, 'Leave the house and call 911 or the gas company. Thanks for reaching out.');
});

test('code: Parse AI reply shows the LLM HTTP status and redacts the key', () => {
  const nodes = { 'Build prompt': { id: 3 } };
  const env = { LLM_API_KEY: 'sk-live-abc123def456' };
  const input = [{ error: { statusCode: 401, status: 401, message: '401 - {"error":{"message":"Incorrect API key provided: sk-live-abc123def456"}}' } }];
  const out = run('Parse AI reply', { nodes, env, input })[0].json;
  assert.equal(out.status, 'needs_review');
  assert.equal(out.error, 'LLM error 401: {"error":{"message":"Incorrect API key provided: [REDACTED]"}}');
});

test('code: Telegram message uses the resume form URL only when scored', () => {
  const lead = { id: 3, source: 'form', name: 'Pat', email: 'p@x.com', phone: null, message: 'help', status: 'awaiting_approval', priority: 'hot', reason: 'r', draft: 'd' };
  const execution = { resumeFormUrl: 'http://h/form-waiting/9' };
  const out = run('Telegram message', { input: [lead], execution });
  assert.ok(out[0].json.telegram.text.includes(execution.resumeFormUrl));
  assert.equal(out[0].json.scored, true);
  const rev = run('Telegram message', { input: [{ ...lead, status: 'needs_review', priority: null, draft: null }], execution, nodes: { 'Parse AI reply': { error: 'bad' } } });
  assert.ok(!rev[0].json.telegram.text.includes('form-waiting'));
  assert.equal(rev[0].json.scored, false);
});

test('code: Telegram message turns an appended reply note into a notice without an approval wait', () => {
  const out = run('Telegram message', {
    input: [{ id: 3, source: 'email', status: 'approved', reply_note: 'More detail from the customer' }],
    execution: { resumeFormUrl: 'http://h/form-waiting/9' },
  });
  assert.equal(out[0].json.id, 3);
  assert.equal(out[0].json.status, 'approved');
  assert.equal(out[0].json.scored, false);
  assert.match(out[0].json.telegram.text, /^Reply on lead #3:/);
  assert.ok(out[0].json.telegram.text.includes('More detail from the customer'));
  assert.ok(!out[0].json.telegram.text.includes('form-waiting'));
});

test('code: Record notification redacts failures and only keeps approval when a channel worked', () => {
  const nodes = {
    'Telegram message': { id: 3, status: 'awaiting_approval' },
    'Check Telegram': { telegram: { ok: false, error: 'bot e2e-only failed' } },
  };
  const bothFailed = run('Record notification', { nodes, input: [{ body: { ok: false, error: 'not_in_channel' } }], env: { TELEGRAM_BOT_TOKEN: 'e2e-only' } });
  assert.equal(bothFailed[0].json.status, 'needs_review');
  assert.equal(bothFailed[0].json.delivered, false);
  assert.match(bothFailed[0].json.alert, /lead #3/);
  assert.ok(!bothFailed[0].json.notify_result.includes('e2e-only'));
  assert.ok(!bothFailed[0].json.alert.includes('e2e-only'));

  nodes['Check Telegram'] = { telegram: { ok: true } };
  const oneWorked = run('Record notification', { nodes, input: [{ skipped: true }] });
  assert.equal(oneWorked[0].json.status, 'awaiting_approval');
  assert.equal(oneWorked[0].json.delivered, true);
  assert.deepEqual(JSON.parse(oneWorked[0].json.notify_result).slack, { ok: null, skipped: true });
});

test('code: Read decision only approves on the exact Approve choice', () => {
  const nodes = { 'Telegram message': { id: 3 } };
  assert.equal(run('Read decision', { nodes, input: [{ Decision: 'Approve' }] })[0].json.decision, 'approve');
  assert.equal(run('Read decision', { nodes, input: [{ Decision: 'Reject' }] })[0].json.decision, 'reject');
  assert.deepEqual(run('Read decision', { nodes, input: [{ Decision: 'approve ' }] }), []);
});

test('code: Read decision turns a timeout with no form data into an expiry', () => {
  const nodes = { 'Telegram message': { id: 3 } };
  // On timeout the Wait node passes on its input, the saved lead row, which has no Decision.
  assert.deepEqual(run('Read decision', { nodes, input: [{ id: 3, status: 'awaiting_approval' }] }), [{ json: { id: 3, expired: true } }]);
});

test('build: an expired wait marks the lead expired and sends one note through the checked path', () => {
  const wait = node('Wait for approval').parameters;
  assert.equal(wait.limitWaitTime, true);
  assert.equal(wait.resumeUnit, 'seconds');
  assert.match(wait.resumeAmount, /\$env\.APPROVAL_WAIT_SECONDS/);
  assert.match(wait.resumeAmount, /604800/);
  assert.equal(built.connections['Read decision'].main[0][0].node, 'Timed out?');
  assert.equal(built.connections['Timed out?'].main[0][0].node, 'Mark expired');
  assert.equal(built.connections['Timed out?'].main[1][0].node, 'Record decision');
  assert.equal(built.connections['Mark expired'].main[0][0].node, 'Expiry note');
  assert.equal(built.connections['Expiry note'].main[0][0].node, 'Telegram message');
  const mark = node('Mark expired').parameters.query;
  assert.match(mark, /SET status = 'expired'/);
  assert.match(mark, /decision IS NULL/);
  assert.match(mark, /status = 'awaiting_approval'/);
  assert.match(node('Record decision').parameters.query, /status = 'awaiting_approval'/, 'a late submit cannot decide an expired lead');
});

test('code: Expiry note adds the note text and skips a lead that was not expired', () => {
  const row = { id: 3, status: 'expired', email: 'p@x.com' };
  const out = run('Expiry note', { input: [row] });
  assert.equal(out[0].json.id, 3);
  assert.equal(out[0].json.status, 'expired');
  assert.match(out[0].json.notify_note, /#3/);
  assert.deepEqual(run('Expiry note', { input: [{ success: true }] }), [], 'no row updated: no note');
});

test('code: Telegram message sends the expiry note, not an approval link', () => {
  const lead = { id: 3, status: 'expired', notify_note: 'Lead #3: approval expired' };
  const out = run('Telegram message', { input: [lead], execution: { resumeFormUrl: 'http://h/form-waiting/9' }, nodes: { 'Parse AI reply': {} } });
  assert.equal(out[0].json.telegram.text, 'Lead #3: approval expired');
  assert.equal(out[0].json.status, 'expired');
  assert.equal(out[0].json.scored, false);
});

test('code: Email content is built for email leads only', () => {
  const lead = { id: 3, source: 'form', name: 'Pat', email: 'p@x.com', draft: 'Hi', status: 'approved' };
  const out = run('Email content', { input: [lead] });
  assert.equal(out[0].json.email.to, 'p@x.com');
  assert.equal(out[0].json.email.text, 'Hi');
  assert.equal(run('Email content', { input: [{ ...lead, email: null }] })[0].json.email, null);
});

test('code: Send email uses Mailpit without auth or STARTTLS and returns the reply Message-ID', async () => {
  const transports = [];
  const messages = [];
  const require = (name) => {
    assert.equal(name, 'nodemailer');
    return {
      createTransport: (options) => {
        transports.push(options);
        return { sendMail: async (message) => {
          messages.push(message);
          return { messageId: '<reply@business.example>' };
        } };
      },
    };
  };
  const email = {
    from: 'Summit Ridge <service@summitridge.example>', to: 'pat@example.com',
    subject: 'Re: AC noise', text: 'We can help.', inReplyTo: '<original@customer.example>',
    references: '<original@customer.example>',
  };
  const out = await run('Send email', {
    input: [{ id: 3, email }], require,
    env: { SMTP_HOST: 'mailpit', SMTP_PORT: '1025', SMTP_USER: '', SMTP_PASSWORD: '', SMTP_SECURE: 'false' },
  });
  assert.deepEqual(transports, [{ host: 'mailpit', port: 1025, secure: false, ignoreTLS: true }]);
  assert.deepEqual(messages, [email]);
  assert.deepEqual(out, [{ json: { id: 3, messageId: '<reply@business.example>' } }]);
});

test('code: Send email uses SMTP auth and TLS settings outside Mailpit', async () => {
  let transportOptions;
  const require = () => ({
    createTransport: (options) => {
      transportOptions = options;
      return { sendMail: async () => ({ messageId: '<reply@business.example>' }) };
    },
  });
  await run('Send email', {
    input: [{ id: 3, email: { to: 'pat@example.com' } }], require,
    env: { SMTP_HOST: 'smtp.example', SMTP_PORT: '465', SMTP_USER: 'mailer', SMTP_PASSWORD: 'secret', SMTP_SECURE: 'true' },
  });
  assert.deepEqual(transportOptions, {
    host: 'smtp.example', port: 465, secure: true, ignoreTLS: false,
    auth: { user: 'mailer', pass: 'secret' },
  });
});

test('code: Send email returns a redacted failure instead of stopping on an SMTP error', async () => {
  const require = () => ({
    createTransport: () => ({ sendMail: async () => {
      const e = new Error('Invalid login: 535 5.7.8 rejected for mailer / smtp-secret-123');
      e.code = 'EAUTH';
      throw e;
    } }),
  });
  const out = await run('Send email', {
    input: [{ id: 3, email: { to: 'pat@example.com' } }], require,
    env: { SMTP_HOST: 'smtp.example', SMTP_PORT: '1', SMTP_USER: 'mailer', SMTP_PASSWORD: 'smtp-secret-123', SMTP_SECURE: 'false' },
  });
  assert.equal(out.length, 1);
  assert.equal(out[0].json.id, 3);
  assert.equal(out[0].json.messageId, undefined);
  assert.match(out[0].json.error, /Invalid login: 535/);
  assert.ok(!out[0].json.error.includes('smtp-secret-123'), 'the SMTP password is redacted');
  assert.match(out[0].json.error, /\[REDACTED\]/);
});

test('build: a failed send is recorded as failed with sent_at untouched and told through the checked path', () => {
  assert.equal(built.connections['Send email'].main[0][0].node, 'Email sent?');
  assert.equal(built.connections['Email sent?'].main[0][0].node, 'Mark sent');
  assert.equal(built.connections['Email sent?'].main[1][0].node, 'Mark send failed');
  assert.equal(built.connections['Mark send failed'].main[0][0].node, 'Send failure note');
  assert.equal(built.connections['Send failure note'].main[0][0].node, 'Telegram message');
  assert.match(node('Email sent?').parameters.conditions.conditions[0].leftValue, /messageId/);
  const mark = node('Mark send failed').parameters;
  assert.match(mark.query, /SET send_result = \$2/);
  assert.match(mark.query, /sent_at IS NULL/);
  assert.ok(!/SET[^W]*sent_at =/.test(mark.query), 'sent_at stays null');
  assert.match(mark.query, /RETURNING \*/);
  assert.match(mark.options.queryReplacement, /'failed: ' \+ \$json\.error/);
});

test('code: Send failure note carries the lead row and the reason to the notify path', () => {
  const row = { id: 3, status: 'approved', email: 'p@x.com', send_result: 'failed: connect ECONNREFUSED' };
  const out = run('Send failure note', { input: [row], nodes: { 'Send email': { id: 3, error: 'connect ECONNREFUSED' } } });
  assert.equal(out[0].json.id, 3);
  assert.equal(out[0].json.status, 'approved');
  assert.match(out[0].json.notify_note, /^Lead #3: /);
  assert.match(out[0].json.notify_note, /connect ECONNREFUSED/);
  assert.deepEqual(run('Send failure note', { input: [{ success: true }], nodes: { 'Send email': {} } }), [], 'no row updated: no note');
});
