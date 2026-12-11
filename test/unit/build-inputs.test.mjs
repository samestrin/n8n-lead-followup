// Branch 2 workflow wiring: email-in workflow and Slack in the main workflow.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { buildWorkflow } from '../../src/build.js';
import { loadBusiness } from '../../src/config.js';

const root = new URL('../../', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');
const sources = Object.fromEntries(['intake.js', 'ai.js', 'notify.js', 'redact.js'].map((f) => [f, read(`src/${f}`)]));
const business = loadBusiness();
const nodeRequire = createRequire(import.meta.url);
const build = (f) => buildWorkflow(JSON.parse(read(`workflows/src/${f}`)), sources, business);
const main = build('lead-followup.json');
const inbox = build('lead-email-in.json');

const nodeIn = (wf, name) => {
  const n = wf.nodes.find((x) => x.name === name);
  assert.ok(n, `no node named ${name} in ${wf.name}`);
  return n;
};

function run(wf, name, { input = [], nodes = {}, execution = {}, env = {} } = {}) {
  const items = input.map((json) => ({ json }));
  const $input = { all: () => items, first: () => items[0] };
  const $ = (n) => ({ first: () => ({ json: nodes[n] }), all: () => [{ json: nodes[n] }] });
  return new Function('$input', '$', '$execution', '$env', 'require', nodeIn(wf, name).parameters.jsCode)($input, $, execution, env, nodeRequire);
}

test('email-in: dist file is up to date, fixed id, needs the IMAP env to be published', () => {
  assert.equal(read('workflows/dist/lead-email-in.json'), JSON.stringify(inbox, null, 2) + '\n', 'run npm run build');
  assert.equal(inbox.id, 'leadEmailIn0001');
  assert.equal(inbox.active, true);
  assert.deepEqual(inbox.meta?.requiresEnv, ['LEADS_IMAP_USER', 'LEADS_IMAP_PASSWORD']);
  assert.equal(main.meta?.requiresEnv, undefined, 'main workflow is always published');
});

test('email-in: IMAP trigger reads headers and text only, leaves mail unread, uses the lead credential', () => {
  const t = nodeIn(inbox, 'Lead inbox');
  assert.equal(t.type, 'n8n-nodes-base.emailReadImap');
  // "resolved" loads every attachment as binary into the trigger's own stored output.
  assert.equal(t.parameters.format, 'simple');
  assert.equal(t.parameters.downloadAttachments, false);
  assert.equal(t.parameters.dataPropertyAttachmentsPrefixName, undefined);
  assert.equal(t.parameters.postProcessAction, 'nothing');
  // n8n 3.x otherwise tracks the last UID and never revisits older unread mail.
  assert.equal(t.parameters.options.trackLastMessageId, false);
  assert.equal(t.credentials?.imap?.id, 'imapLeads0001');
});

test('email-in: fallback hashing uses the allowed crypto built-in', () => {
  const code = nodeIn(inbox, 'Normalize email').parameters.jsCode;
  assert.match(code, /const \{ createHash \} = require\('crypto'\);/);
  assert.doesNotMatch(code, /require\('node:crypto'\)/);
  assert.doesNotMatch(code, /^import /m);
  assert.match(read('compose.yml'), /NODE_FUNCTION_ALLOW_BUILTIN: crypto/);
});

test('email-in: hands each lead to the main workflow without waiting', () => {
  const x = nodeIn(inbox, 'Send to lead follow-up');
  assert.equal(x.type, 'n8n-nodes-base.executeWorkflow');
  assert.equal(x.parameters.workflowId.value, 'leadFollowup0001');
  assert.equal(x.parameters.mode, 'each');
  assert.equal(x.parameters.options.waitForSubWorkflow, false);
});

test('email-in: Normalize email keeps leads and drops skipped or bad mail', () => {
  const good = { from: 'Kim <kim@example.com>', subject: 'Help', textPlain: 'AC out', metadata: { 'message-id': '<m1@x>' } };
  const out = run(inbox, 'Normalize email', { input: [good] });
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].json.row, {
    source: 'email', name: 'Kim', email: 'kim@example.com', phone: null,
    message: 'Subject: Help\n\nAC out', external_id: '<m1@x>', subject: 'Help', threading_ids: [], sender_auth: 'unknown',
  });
  const authenticated = {
    ...good,
    metadata: { ...good.metadata, 'authentication-results': 'mail.example; spf=pass' },
  };
  const authenticatedOut = run(inbox, 'Normalize email', { input: [authenticated], env: { AUTH_RESULTS_SERVER: 'mail.example' } });
  assert.equal(authenticatedOut[0].json.row.sender_auth, 'pass');
  const auto = { ...good, metadata: { 'auto-submitted': 'auto-replied' } };
  const own = { ...good, from: business.fromEmail };
  assert.deepEqual(run(inbox, 'Normalize email', { input: [auto] }), []);
  assert.deepEqual(run(inbox, 'Normalize email', { input: [own] }), []);
  assert.deepEqual(run(inbox, 'Normalize email', { input: [{}] }), []);
});

test('main: checks email threading before saving an unmatched lead with sender authentication', () => {
  assert.equal(nodeIn(main, 'From email workflow').type, 'n8n-nodes-base.executeWorkflowTrigger');
  assert.equal(nodeIn(main, 'From email workflow').parameters.inputSource, 'passthrough');
  const save = nodeIn(main, 'Save email lead');
  assert.match(save.parameters.query, /sender_auth/);
  assert.match(save.parameters.query, /RETURNING id, source, name, email, phone, message, subject, sender_auth/);
  assert.match(save.parameters.options.queryReplacement, /\$\('From email workflow'\)\.first\(\)\.json\.row\.subject/);
  assert.match(save.parameters.options.queryReplacement, /\$\('From email workflow'\)\.first\(\)\.json\.row\.sender_auth/);
  assert.doesNotMatch(save.parameters.options.queryReplacement, /\$json\.row/, 'lookup output does not contain the original row');
  assert.deepEqual(main.connections['From email workflow'].main[0].map((c) => c.node), ['Find replied-to reply']);
  assert.deepEqual(main.connections['Find replied-to reply'].main[0].map((c) => c.node), ['Reply to a reply?']);
  assert.deepEqual(main.connections['Reply to a reply?'].main[1].map((c) => c.node), ['Save email lead']);
  assert.deepEqual(main.connections['Save email lead'].main[0].map((c) => c.node), ['Lead saved?']);
});

test('main: form and call rows carry subject null', () => {
  const f = run(main, 'Normalize form', { input: [{ Name: 'Pat', Email: 'p@x.com', Message: 'help' }] });
  assert.equal(f[0].json.row.subject, null);
});

test('main: Slack post runs only when configured and both delivery results are checked', () => {
  const gate = nodeIn(main, 'Slack configured?');
  assert.match(JSON.stringify(gate.parameters), /SLACK_BOT_TOKEN/);
  assert.match(JSON.stringify(gate.parameters), /SLACK_CHANNEL_ID/);
  const post = nodeIn(main, 'Send Slack');
  assert.equal(post.onError, 'continueRegularOutput');
  assert.match(post.parameters.url, /chat\.postMessage/);
  assert.match(JSON.stringify(post.parameters), /\$env\.SLACK_BOT_TOKEN/);
  assert.deepEqual(main.connections['Send Telegram'].main[0].map((c) => c.node), ['Check Telegram']);
  assert.deepEqual(main.connections['Check Telegram'].main[0].map((c) => c.node), ['Slack configured?']);
  const [yes, no] = main.connections['Slack configured?'].main;
  assert.deepEqual(yes.map((c) => c.node), ['Send Slack']);
  assert.deepEqual(no.map((c) => c.node), ['Skip Slack']);
  assert.deepEqual(main.connections['Send Slack'].main[0].map((c) => c.node), ['Record notification']);
  assert.deepEqual(main.connections['Skip Slack'].main[0].map((c) => c.node), ['Record notification']);
  assert.deepEqual(main.connections['Save notification result'].main[0].map((c) => c.node), ['Notification delivered?']);
});

test('main: Telegram message node also builds the Slack payload with the same link', () => {
  const lead = { id: 3, source: 'email', name: 'Kim', email: 'k@x.com', phone: null, message: 'help', status: 'awaiting_approval', priority: 'warm', reason: 'r', draft: 'd' };
  const execution = { resumeFormUrl: 'http://h/form-waiting/9' };
  const out = run(main, 'Telegram message', { input: [lead], execution });
  assert.ok(out[0].json.slack.text.includes(execution.resumeFormUrl));
  assert.equal(out[0].json.slack.unfurl_links, false);
});

test('main: Email content uses the lead subject for email leads', () => {
  const out = run(main, 'Email content', { input: [{ id: 3, email: 'k@x.com', draft: 'Hi', subject: 'AC noise' }] });
  assert.equal(out[0].json.email.subject, 'Re: AC noise');
});
