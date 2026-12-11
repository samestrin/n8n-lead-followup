import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, chmodSync, mkdtempSync, mkdirSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Copied from the real `n8n import:credentials` output on a fresh database: the e2e
// stack's first start, n8n 3.4.3 (CI run 47924457546; migration lines left out).
const MISSING_KEY = [
  'Acquiring database migration lock...',
  'Migrations in progress, please do NOT stop the process.',
  '[license SDK] Skipping renewal on init: renewOnInit is disabled in config',
  '[license SDK] Skipping renewal on init: license cert is not initialized',
  'An error occurred while importing credentials. See log messages for details.',
  'No active encryption key found',
  'No active encryption key found',
].join('\n');
// Copied from the real `n8n import:workflow --separate` output (n8n 3.4.3, CI run
// 47924170525) for a
// workflow file that is not valid JSON. n8n itself prints the JSON error twice.
const BROKEN_WORKFLOW = [
  'Acquiring database migration lock...',
  '[license SDK] Skipping renewal on init: renewOnInit is disabled in config',
  '[license SDK] Skipping renewal on init: license cert is not initialized',
  'An error occurred while importing workflows. See log messages for details.',
  "Expected property name or '}' in JSON at position 1 (line 1 column 2)",
  "Expected property name or '}' in JSON at position 1 (line 1 column 2)",
].join('\n');

// A fake n8n: import:credentials prints the missing-key text until a side-port
// start has run (FAKE_CREDS=missing-key); import:workflow prints the broken-workflow
// error (FAKE_WORKFLOW=broken); a start with N8N_PORT set answers /healthz.
const FAKE_N8N = `#!/bin/sh
echo "n8n $* port=\${N8N_PORT:-}" >> "$FAKE_DIR/calls"
case "$1" in
  import:credentials)
    if [ "$FAKE_CREDS" = missing-key ] && [ ! -f "$FAKE_DIR/started" ]; then cat "$FAKE_DIR/missing-key.txt"; exit 1; fi
    if [ "$FAKE_CREDS" = other ]; then echo "Error: connect ECONNREFUSED 172.18.0.2:5432" >&2; exit 1; fi ;;
  import:workflow)
    if [ "$FAKE_WORKFLOW" = broken ]; then cat "$FAKE_DIR/broken.txt" >&2; exit 1; fi ;;
  start)
    if [ -n "\${N8N_PORT:-}" ]; then
      touch "$FAKE_DIR/started"
      exec node -e "require('http').createServer((q, r) => r.end('ok')).listen(process.env.N8N_PORT)"
    fi ;;
esac
exit 0
`;

// A fake sleep records how long bootstrap asked to wait and returns at once.
const FAKE_SLEEP = '#!/bin/sh\necho "sleep $*" >> "$FAKE_DIR/calls"\n';

function freePort() {
  return new Promise((done) => {
    const s = createServer().listen(0, () => {
      const { port } = s.address();
      s.close(() => done(port));
    });
  });
}

async function runBootstrap(fake) {
  const dir = mkdtempSync(join(tmpdir(), 'bootstrap-'));
  const bin = join(dir, 'bin');
  const workflows = join(dir, 'workflows');
  mkdirSync(bin);
  mkdirSync(workflows);
  writeFileSync(join(workflows, 'a.json'), JSON.stringify({ id: 'wfA0001', name: 'A' }));
  writeFileSync(join(dir, 'missing-key.txt'), `${MISSING_KEY}\n`);
  writeFileSync(join(dir, 'broken.txt'), `${BROKEN_WORKFLOW}\n`);
  writeFileSync(join(bin, 'n8n'), FAKE_N8N);
  writeFileSync(join(bin, 'sleep'), FAKE_SLEEP);
  chmodSync(join(bin, 'n8n'), 0o755);
  chmodSync(join(bin, 'sleep'), 0o755);
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_DIR: dir,
    TMPDIR: dir,
    WORKFLOWS_DIR: workflows,
    N8N_FIRST_START_PORT: String(await freePort()),
    PG_HOST: 'pg', PG_DB: 'db', PG_USER: 'u', PG_PASSWORD: 'p',
    SMTP_HOST: 'smtp', SMTP_PORT: '25', MISSED_CALL_USER: 'mc', MISSED_CALL_PASSWORD: 'mcp',
    ...fake,
  };
  const r = spawnSync('/bin/sh', [resolve('docker/bootstrap.sh')], { env, encoding: 'utf8', timeout: 30000 });
  const calls = existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n') : [];
  return { status: r.status, out: r.stdout + r.stderr, calls };
}

const count = (text, part) => text.split(part).length - 1;

test('the missing-key error runs the first-start path, then imports and starts n8n', async () => {
  const { status, out, calls } = await runBootstrap({ FAKE_CREDS: 'missing-key' });
  assert.equal(status, 0, out);
  assert.match(out, /bootstrap: first start, seeding the encryption key/);
  const side = calls.findIndex((c) => /^n8n start port=\d+$/.test(c));
  assert.ok(side > 0, calls.join('\n'));
  assert.match(calls[side - 1], /^n8n import:credentials/, 'first start comes right after the failed credentials import');
  assert.deepEqual(calls.slice(side + 1).filter((c) => c.startsWith('n8n')), [
    `n8n import:credentials --input=${calls[0].split('--input=')[1]}`,
    `n8n import:workflow --separate --input=${calls.find((c) => c.startsWith('n8n import:workflow')).split('--input=')[1]}`,
    'n8n publish:workflow --id=wfA0001 port=',
    'n8n start port=',
  ]);
});

test('a broken workflow exits non-zero after one clear error and a delay, with no first start', async () => {
  const { status, out, calls } = await runBootstrap({ FAKE_WORKFLOW: 'broken' });
  assert.notEqual(status, 0);
  assert.equal(count(out, BROKEN_WORKFLOW), 1, out);
  assert.equal(count(out, 'bootstrap: '), 1, out);
  assert.match(out, /bootstrap: import failed/);
  assert.doesNotMatch(out, /first start/);
  assert.ok(!calls.some((c) => c.startsWith('n8n start')), calls.join('\n'));
  const last = calls.at(-1);
  assert.match(last, /^sleep \d+$/, 'the delay is the last thing before exit');
  assert.ok(Number(last.split(' ')[1]) >= 5, last);
});

test('any other credentials import error exits non-zero after a delay, with no first start', async () => {
  const { status, out, calls } = await runBootstrap({ FAKE_CREDS: 'other' });
  assert.notEqual(status, 0);
  assert.equal(count(out, 'ECONNREFUSED'), 1, out);
  assert.equal(count(out, 'bootstrap: '), 1, out);
  assert.ok(!calls.some((c) => c.startsWith('n8n start') || c.startsWith('n8n import:workflow')), calls.join('\n'));
  assert.match(calls.at(-1), /^sleep \d+$/);
});

test('a broken workflow after the first start also exits after a delay', async () => {
  const { status, out, calls } = await runBootstrap({ FAKE_CREDS: 'missing-key', FAKE_WORKFLOW: 'broken' });
  assert.notEqual(status, 0);
  assert.match(out, /first start/);
  assert.equal(count(out, BROKEN_WORKFLOW), 1, out);
  assert.equal(calls.filter((c) => c === 'n8n start port=').length, 0, 'the real start never runs');
  assert.match(calls.at(-1), /^sleep \d+$/);
});

test('a public https URL with the example missed-call password is refused before any import', async () => {
  const { status, out, calls } = await runBootstrap({ WEBHOOK_URL: 'https://n8n.example.com/', MISSED_CALL_PASSWORD: 'change-me' });
  assert.notEqual(status, 0);
  assert.equal(count(out, 'bootstrap: '), 1, out);
  assert.match(out, /bootstrap: MISSED_CALL_PASSWORD is still change-me/);
  assert.ok(!calls.some((c) => c.startsWith('n8n')), calls.join('\n'));
  assert.match(calls.at(-1), /^sleep \d+$/);
});

test('an upper-case HTTPS scheme with the example missed-call password is also refused', async () => {
  const { status, out, calls } = await runBootstrap({ WEBHOOK_URL: 'HTTPS://n8n.example.com/', MISSED_CALL_PASSWORD: 'change-me' });
  assert.notEqual(status, 0);
  assert.match(out, /bootstrap: MISSED_CALL_PASSWORD is still change-me/);
  assert.ok(!calls.some((c) => c.startsWith('n8n')), calls.join('\n'));
});

test('an http URL with the example missed-call password still starts (LAN)', async () => {
  const { status, out, calls } = await runBootstrap({ WEBHOOK_URL: 'http://localhost:5678/', MISSED_CALL_PASSWORD: 'change-me' });
  assert.equal(status, 0, out);
  assert.equal(calls.at(-1), 'n8n start port=');
});

test('a public https URL with a real missed-call password starts', async () => {
  const { status, out, calls } = await runBootstrap({ WEBHOOK_URL: 'https://n8n.example.com/', MISSED_CALL_PASSWORD: 'a-long-random-value' });
  assert.equal(status, 0, out);
  assert.equal(calls.at(-1), 'n8n start port=');
});
