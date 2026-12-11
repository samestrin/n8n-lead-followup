import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, chmodSync, mkdtempSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOUR = 60 * 60 * 1000;
const ago = (ms) => new Date(Date.now() - ms).toISOString().replace('Z', '123456Z'); // docker prints nanoseconds

// A fake docker that answers from a JSON state file and logs every call.
const FAKE = `#!/usr/bin/env node
const fs = require('node:fs');
const s = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf8'));
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(a) + '\\n');
const label = (args) => args[args.indexOf('--filter') + 1].replace(/^label=/, '');
const byLabel = (items, l) => items.filter((i) => (l.includes('=') ? i.project === l.split('=')[1] : true));
const out = (lines) => lines.length && process.stdout.write(lines.join('\\n') + '\\n');
if (a[0] === 'ps') out(byLabel(s.containers, label(a)).map((c) => c.id));
else if (a[0] === 'inspect') out(a.slice(3).map((id) => s.containers.find((c) => c.id === id))
  .map((c) => [c.id, c.project, c.created].join('\\t')));
else if (a[0] === 'volume' && a[1] === 'ls') out(byLabel(s.volumes, label(a)).map((v) => v.name));
else if (a[0] === 'network' && a[1] === 'ls') out(byLabel(s.networks, label(a)).map((n) => n.name));
else if (a.includes('rm') && !a.slice(a.indexOf('rm') + 1).some((x) => !x.startsWith('-'))) {
  // Like the real CLI: rm with nothing to remove is a usage error.
  process.stderr.write('"' + a.slice(0, a.indexOf('rm') + 1).join(' ') + '" requires at least 1 argument.\\n');
  process.exit(1);
}
else if (a.includes('rm') && s.rmStderr) { process.stderr.write(s.rmStderr); process.exit(1); }
`;

function prune(state) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-docker-'));
  writeFileSync(join(dir, 'docker'), FAKE);
  chmodSync(join(dir, 'docker'), 0o755);
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ volumes: [], networks: [], ...state }));
  const r = spawnSync(process.execPath, ['scripts/e2e-prune.mjs'], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_STATE: join(dir, 'state.json'), FAKE_LOG: join(dir, 'log') },
    encoding: 'utf8',
  });
  const log = existsSync(join(dir, 'log')) ? readFileSync(join(dir, 'log'), 'utf8') : '';
  const calls = log.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { ...r, calls, removed: calls.filter((c) => c.includes('rm')) };
}

const stack = (project, age, n = 2) => ({
  containers: Array.from({ length: n }, (_, i) => ({ id: `${project}-c${i}`, project, created: ago(age) })),
  volumes: [{ name: `${project}_n8n_data`, project }],
  networks: [{ name: `${project}_default`, project }],
});
const merge = (...stacks) => Object.fromEntries(['containers', 'volumes', 'networks']
  .map((k) => [k, stacks.flatMap((s) => s[k])]));

test('removes a cancelled run\'s stack older than 2 hours: containers, volumes and network', () => {
  const r = prune(stack('n8n-lead-followup-ci-1', 3 * HOUR));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.removed, [
    ['rm', '-f', '-v', 'n8n-lead-followup-ci-1-c0', 'n8n-lead-followup-ci-1-c1'],
    ['volume', 'rm', 'n8n-lead-followup-ci-1_n8n_data'],
    ['network', 'rm', 'n8n-lead-followup-ci-1_default'],
  ]);
  assert.match(r.stdout, /n8n-lead-followup-ci-1/);
});

test('a stale stack whose volumes and network are already gone still loses its containers', () => {
  const r = prune({ ...stack('n8n-lead-followup-ci-1', 3 * HOUR), volumes: [], networks: [] });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.removed, [['rm', '-f', '-v', 'n8n-lead-followup-ci-1-c0', 'n8n-lead-followup-ci-1-c1']]);
});

test('a stale stack with a volume but no network loses the volume', () => {
  const r = prune({ ...stack('n8n-lead-followup-ci-1', 3 * HOUR), networks: [] });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.removed.slice(1), [['volume', 'rm', 'n8n-lead-followup-ci-1_n8n_data']]);
});

test('keeps a stack younger than 2 hours (a job still running on the other runner)', () => {
  const r = prune(stack('n8n-lead-followup-ci-2', 30 * 60 * 1000));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.removed, []);
});

test('a stack counts as stale only when its newest container is over 2 hours old', () => {
  const s = stack('n8n-lead-followup-ci-1', 5 * HOUR);
  s.containers[1].created = ago(HOUR);
  assert.deepEqual(prune(s).removed, []);
});

test('never touches another project, however old', () => {
  const others = ['n8n-lead-followup', 'lead-followup-2', 'n8n-lead-followup-ci', 'other-repo-ci-1', 'x-n8n-lead-followup-ci-1'];
  const r = prune(merge(...others.map((p) => stack(p, 48 * HOUR)), stack('n8n-lead-followup-ci-2', 3 * HOUR)));
  assert.equal(r.status, 0, r.stderr);
  const touched = r.removed.flatMap((c) => c.slice(c.indexOf('rm') + 1).filter((x) => !x.startsWith('-')));
  assert.ok(touched.length > 0);
  for (const name of touched) assert.ok(name.startsWith('n8n-lead-followup-ci-2'), `removed ${name}`);
  // Volume and network lookups ask for the stale project only.
  for (const c of r.calls.filter((c) => c[1] === 'ls')) {
    assert.equal(c.at(-1), 'label=com.docker.compose.project=n8n-lead-followup-ci-2');
  }
});

test('no compose containers on the host: nothing to inspect or remove', () => {
  const r = prune({ containers: [] });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.calls.map((c) => c[0]), ['ps']);
});

test('a container with an unreadable creation time keeps its stack', () => {
  const s = stack('n8n-lead-followup-ci-1', 3 * HOUR);
  s.containers[0].created = 'not a date';
  const r = prune(s);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.removed, []);
});

test('something the other job already removed is not an error; any other docker error is', () => {
  const gone = prune({ ...stack('n8n-lead-followup-ci-1', 3 * HOUR), rmStderr: 'Error response from daemon: No such container: x\n' });
  assert.equal(gone.status, 0, gone.stderr);
  assert.equal(gone.removed.length, 3);
  const broken = prune({ ...stack('n8n-lead-followup-ci-1', 3 * HOUR), rmStderr: 'permission denied\n' });
  assert.notEqual(broken.status, 0);
  assert.match(broken.stderr, /permission denied/);
});

test('the prefix matches the project names scripts/e2e-env.sh gives the runners', () => {
  const script = readFileSync('scripts/e2e-prune.mjs', 'utf8');
  const prefix = script.match(/const PREFIX = '([^']+)'/)[1];
  const env = readFileSync('scripts/e2e-env.sh', 'utf8');
  assert.match(env, new RegExp(`COMPOSE_PROJECT_NAME=${prefix}\\$n\\b`));
});
