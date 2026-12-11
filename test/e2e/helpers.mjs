import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

// Same host port vars and defaults as compose.yml and compose.test.yml.
const env = process.env;
export const N8N = env.E2E_N8N_URL || `http://localhost:${env.N8N_HOST_PORT || 5678}`;
export const STUB = env.E2E_STUB_URL || `http://localhost:${env.STUB_HOST_PORT || 18080}`;
export const MAILPIT = env.E2E_MAILPIT_URL || `http://localhost:${env.MAILPIT_HOST_PORT || 18025}`;
// Same compose command as the npm e2e:* scripts (E2E_STACK picks the env file).
const compose = (args, opts) => execFileSync('scripts/e2e-compose.sh', args, opts);

export async function poll(fn, { timeout = 30000, every = 300, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(every);
  }
  throw new Error(`timed out waiting for ${what} (last: ${last instanceof Error ? last.message : JSON.stringify(last)})`);
}

// One SQL query, rows returned as objects. The query must select row_to_json(...).
export function sql(query) {
  const out = compose(['exec', '-T', 'postgres',
    'psql', '-U', 'n8n', '-d', 'n8n', '-At', '-v', 'ON_ERROR_STOP=1', '-c', query], { encoding: 'utf8' });
  return out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

export const leadByEmail = (email) =>
  sql(`SELECT row_to_json(l) FROM demo.leads l WHERE email = '${email.replace(/'/g, "''")}'`);
// n8n's stored run data (execution_data.data) for each email-in run that holds `text`:
// its size and, per needle, whether the data contains it.
const quote = (s) => `'${s.replace(/'/g, "''")}'`;
export const emailRunsHolding = (text, needles = []) =>
  sql(`SELECT row_to_json(r) FROM (SELECT d."executionId" AS id, length(d.data) AS size,
    json_build_array(${needles.map((n) => `strpos(d.data, ${quote(n)}) > 0`).join(', ')}) AS found
    FROM execution_data d JOIN execution_entity e ON e.id = d."executionId"
    WHERE e."workflowId" = 'leadEmailIn0001' AND strpos(d.data, ${quote(text)}) > 0) r`);
export const leadByCallSid = (sid) =>
  sql(`SELECT row_to_json(l) FROM demo.leads l WHERE external_id = '${sid.replace(/'/g, "''")}'`);

export async function stubCalls() {
  return (await fetch(`${STUB}/_calls`)).json();
}

export async function telegramFor(leadId) {
  return poll(async () => (await stubCalls()).find((c) => c.kind === 'telegram' && c.body.text.includes(`#${leadId}:`)),
    { what: `telegram message for lead ${leadId}` });
}

export function approvalUrl(telegramText) {
  const m = telegramText.match(/Approve or reject: (\S+)/);
  return m && m[1];
}

// Submits an n8n form (trigger or wait form). Values are given in field order.
// The approval message is sent just before the Wait node starts, so the form can
// be "not ready" for a moment. Retry the page until its fields appear.
export async function submitForm(url, values, { timeout = 10000 } = {}) {
  let html = '';
  const fieldNames = () => [...new Set([...html.matchAll(/name=['"](field-\d+)['"]/g)].map((m) => m[1]))];
  const names = await poll(async () => {
    html = await (await fetch(url)).text();
    return fieldNames().length >= values.length && fieldNames();
  }, { timeout, every: 250, what: `form fields at ${url}` }).catch(() => {
    throw new Error(`form at ${url} has fields ${fieldNames().join(',')}; page starts: ${html.slice(0, 200)}`);
  });
  const fd = new FormData();
  values.forEach((v, i) => fd.append(names[i], v));
  return fetch(url, { method: 'POST', body: fd });
}

export async function mailTo(address) {
  const res = await (await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}`)).json();
  return res.messages || [];
}

export async function mailBody(id) {
  return (await fetch(`${MAILPIT}/api/v1/message/${id}`)).json();
}

export async function mailHeaders(id) {
  return (await fetch(`${MAILPIT}/api/v1/message/${id}/headers`)).json();
}

// Same values as MISSED_CALL_USER / MISSED_CALL_PASSWORD in test/e2e/test.env.
const CALL_AUTH = `Basic ${Buffer.from('twilio:e2e-only').toString('base64')}`;

export function postCall(body, { auth = CALL_AUTH } = {}) {
  const headers = { 'content-type': 'application/x-www-form-urlencoded' };
  if (auth) headers.authorization = auth;
  return fetch(`${N8N}/webhook/missed-call`, {
    method: 'POST',
    headers,
    body: new URLSearchParams(body).toString(),
  });
}

export const uid = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
export const callSid = () => `CA${[...Array(32)].map(() => Math.floor(Math.random() * 16).toString(16)).join('')}`;

export async function waitForStack() {
  await poll(async () => (await fetch(`${N8N}/healthz`)).ok, { timeout: 120000, what: 'n8n health' });
  // Webhooks are live once a bad payload gets the 400 from the workflow.
  await poll(async () => (await postCall({})).status === 400, { timeout: 120000, what: 'active workflow' });
}

export function restartN8n() {
  compose(['restart', 'n8n'], { stdio: 'ignore' });
}

export function stopN8n() {
  compose(['stop', '-t', '1', 'n8n'], { stdio: 'ignore' });
}

export function startN8n() {
  compose(['start', 'n8n'], { stdio: 'ignore' });
}

// Recreates the n8n container with some env values replaced (shell env wins over
// the stack's env file in compose). Call with no overrides to restore the stack.
export function recreateN8n(overrides = {}) {
  compose(['up', '-d', '--no-deps', '--force-recreate', '--wait', 'n8n'],
    { stdio: 'ignore', env: { ...env, ...overrides } });
}

export function n8nLogs() {
  return compose(['logs', '--no-color', 'n8n'], { encoding: 'utf8' });
}

export const SMTP_PORT = Number(env.E2E_SMTP_PORT || env.GREENMAIL_HOST_PORT || 13025);

// Sends one raw email to the test mail server (GreenMail) over plain SMTP.
// An attachment ({ filename, content: Buffer }) makes it multipart/mixed.
export async function sendMail({ from, to = 'leads@local', subject, text, messageId, date = new Date().toUTCString(), headers = {}, attachment }) {
  const { createConnection } = await import('node:net');
  const boundary = `b-${uid()}`;
  const textLines = text.split('\n');
  const body = attachment ? [
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    ...textLines,
    `--${boundary}`,
    `Content-Type: application/octet-stream; name="${attachment.filename}"`,
    `Content-Disposition: attachment; filename="${attachment.filename}"`,
    'Content-Transfer-Encoding: base64',
    '',
    ...(attachment.content.toString('base64').match(/.{1,76}/g) || []),
    `--${boundary}--`,
  ] : textLines;
  const lines = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    ...(messageId ? [`Message-ID: ${messageId}`] : []),
    `Date: ${date}`,
    'MIME-Version: 1.0',
    attachment ? `Content-Type: multipart/mixed; boundary="${boundary}"` : 'Content-Type: text/plain; charset=utf-8',
    ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
    '',
    ...body.map((l) => (l.startsWith('.') ? `.${l}` : l)),
  ];
  const address = from.match(/<([^>]+)>/)?.[1] || from;
  const steps = ['EHLO e2e', `MAIL FROM:<${address}>`, `RCPT TO:<${to}>`, 'DATA', `${lines.join('\r\n')}\r\n.`, 'QUIT'];
  await new Promise((resolve, reject) => {
    const sock = createConnection(SMTP_PORT, 'localhost');
    let buf = '';
    let i = -1;
    sock.on('data', (d) => {
      buf += d.toString();
      if (!/\r\n$/.test(buf) || /^\d{3}-/m.test(buf.split('\r\n').filter(Boolean).pop())) return;
      const code = Number(buf.slice(0, 3));
      buf = '';
      if (code >= 400) return reject(new Error(`SMTP error ${code} at step ${i}`));
      i += 1;
      if (i < steps.length) sock.write(`${steps[i]}\r\n`);
      else sock.end();
    });
    sock.on('end', resolve);
    sock.on('error', reject);
  });
}

export async function slackFor(leadId) {
  return poll(async () => (await stubCalls()).find((c) => c.kind === 'slack' && c.body.text.includes(`#${leadId}:`)),
    { what: `slack message for lead ${leadId}` });
}
