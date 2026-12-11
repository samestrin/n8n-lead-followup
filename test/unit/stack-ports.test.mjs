import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, chmodSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const read = (f) => readFileSync(f, 'utf8');

// Host ports come from env vars; the defaults are the ports the stack always used.
test('compose host ports are env vars with the old ports as defaults', () => {
  const main = read('compose.yml');
  const t = read('compose.test.yml');
  assert.match(main, /- "\$\{N8N_HOST_PORT:-5678\}:5678"/);
  assert.match(main, /- "\$\{MAILPIT_HOST_PORT:-18025\}:8025"/);
  assert.match(t, /- "\$\{STUB_HOST_PORT:-18080\}:8080"/);
  assert.match(t, /- "\$\{GREENMAIL_HOST_PORT:-13025\}:3025"/);
  for (const text of [main, t]) {
    assert.doesNotMatch(text, /container_name:/, 'a fixed container name blocks a second stack');
    assert.doesNotMatch(text, /- "\d+:\d+"/, 'every host port must be configurable');
  }
});

test('test env files derive N8N_PUBLIC_URL from N8N_HOST_PORT', () => {
  for (const f of ['test/e2e/test.env', 'test/e2e/bare.env']) {
    assert.match(read(f), /^N8N_PUBLIC_URL=http:\/\/localhost:\$\{N8N_HOST_PORT:-5678\}\/$/m, f);
  }
});

function helperUrls(env) {
  const code = "import('./test/e2e/helpers.mjs').then((m) => console.log(JSON.stringify({ n8n: m.N8N, stub: m.STUB, mailpit: m.MAILPIT, smtp: m.SMTP_PORT })))";
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^E2E_|_HOST_PORT$/.test(k)));
  return JSON.parse(execFileSync(process.execPath, ['-e', code], { env: { ...clean, ...env }, encoding: 'utf8' }));
}

test('e2e helper URLs default to the old ports', () => {
  assert.deepEqual(helperUrls({}), {
    n8n: 'http://localhost:5678', stub: 'http://localhost:18080', mailpit: 'http://localhost:18025', smtp: 13025,
  });
});

test('e2e helper URLs follow the host port vars', () => {
  assert.deepEqual(helperUrls({
    N8N_HOST_PORT: '25678', STUB_HOST_PORT: '28080', MAILPIT_HOST_PORT: '28025', GREENMAIL_HOST_PORT: '23025',
  }), {
    n8n: 'http://localhost:25678', stub: 'http://localhost:28080', mailpit: 'http://localhost:28025', smtp: 23025,
  });
});

test('explicit E2E_* URLs still win over the port vars', () => {
  const urls = helperUrls({ N8N_HOST_PORT: '25678', E2E_N8N_URL: 'http://n8n.test:1', E2E_SMTP_PORT: '2' });
  assert.equal(urls.n8n, 'http://n8n.test:1');
  assert.equal(urls.smtp, 2);
});

// Runs check-ready.sh with a fake curl that records the URL it was given.
function checkReadyUrl(env, args = []) {
  const bin = mkdtempSync(join(tmpdir(), 'fake-curl-'));
  writeFileSync(join(bin, 'curl'), '#!/bin/sh\nfor a; do last="$a"; done\necho "$last" > "$URL_OUT"\nprintf 401\n');
  chmodSync(join(bin, 'curl'), 0o755);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'N8N_HOST_PORT'));
  execFileSync('sh', ['scripts/check-ready.sh', ...args], {
    env: { ...clean, ...env, URL_OUT: join(bin, 'url'), PATH: `${bin}:${process.env.PATH}` }, stdio: 'ignore',
  });
  return read(join(bin, 'url')).trim();
}

test('check-ready.sh targets N8N_HOST_PORT, default 5678', () => {
  assert.equal(checkReadyUrl({}), 'http://localhost:5678/webhook/missed-call');
  assert.equal(checkReadyUrl({ N8N_HOST_PORT: '25678' }), 'http://localhost:25678/webhook/missed-call');
  assert.equal(checkReadyUrl({ N8N_HOST_PORT: '25678' }, ['http://other:1']), 'http://other:1/webhook/missed-call');
});
