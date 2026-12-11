import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, chmodSync, mkdtempSync } from 'node:fs';
import { spawnSync, execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const KEYS = ['COMPOSE_PROJECT_NAME', 'N8N_HOST_PORT', 'MAILPIT_HOST_PORT', 'STUB_HOST_PORT', 'GREENMAIL_HOST_PORT'];
const cleanEnv = () => Object.fromEntries(Object.entries(process.env)
  .filter(([k]) => !['RUNNER_NAME', 'GITHUB_ENV', 'E2E_STACK', ...KEYS].includes(k)));
const parse = (text) => Object.fromEntries(text.trim().split('\n').filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2)));

function e2eEnv(env) {
  return spawnSync('sh', ['scripts/e2e-env.sh'], { env: { ...cleanEnv(), ...env }, encoding: 'utf8' });
}

test('the two runners get different project names and disjoint port blocks', () => {
  const [a, b] = ['host-1', 'host-2'].map((n) => {
    const r = e2eEnv({ RUNNER_NAME: n });
    assert.equal(r.status, 0, r.stderr);
    return parse(r.stdout);
  });
  assert.deepEqual(Object.keys(a).sort(), [...KEYS].sort());
  assert.equal(a.COMPOSE_PROJECT_NAME, 'n8n-lead-followup-ci-1');
  assert.equal(b.COMPOSE_PROJECT_NAME, 'n8n-lead-followup-ci-2');
  const ports = (v) => KEYS.slice(1).map((k) => Number(v[k]));
  const all = [...ports(a), ...ports(b)];
  assert.equal(new Set(all).size, all.length, 'every port is distinct');
  // Not the default ports a local stack uses.
  for (const p of all) assert.ok(![5678, 18025, 18080, 13025].includes(p), `${p} is a default port`);
  for (const p of all) assert.ok(p > 1024 && p < 65536, `${p} is a usable port`);
});

test('the same runner always gets the same values', () => {
  assert.equal(e2eEnv({ RUNNER_NAME: 'host-2' }).stdout, e2eEnv({ RUNNER_NAME: 'other-host-2' }).stdout);
});

// A GitHub-hosted VM runs one job, so the default ports are free there.
test('any other runner name gets the default ports and the hosted project name', () => {
  for (const name of ['GitHub Actions 3', 'host', 'host-3', 'host-12', 'host-1-x', 'host-0']) {
    const r = e2eEnv({ RUNNER_NAME: name });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(parse(r.stdout), {
      COMPOSE_PROJECT_NAME: 'n8n-lead-followup-ci-hosted',
      N8N_HOST_PORT: '5678',
      MAILPIT_HOST_PORT: '18025',
      STUB_HOST_PORT: '18080',
      GREENMAIL_HOST_PORT: '13025',
    }, name);
  }
});

test('a missing or empty runner name fails', () => {
  for (const name of [undefined, '']) {
    const r = e2eEnv(name === undefined ? {} : { RUNNER_NAME: name });
    assert.notEqual(r.status, 0, `RUNNER_NAME=${name} should fail`);
    assert.equal(r.stdout, '', `RUNNER_NAME=${name} prints no values`);
    assert.match(r.stderr, /RUNNER_NAME/);
  }
});

test('in CI the values are appended to $GITHUB_ENV', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'gh-env-')), 'env');
  writeFileSync(file, 'EARLIER=1\n');
  const r = e2eEnv({ RUNNER_NAME: 'host-1', GITHUB_ENV: file });
  assert.equal(r.status, 0, r.stderr);
  const written = readFileSync(file, 'utf8');
  assert.ok(written.startsWith('EARLIER=1\n'), 'appends, does not overwrite');
  assert.deepEqual(parse(written.slice('EARLIER=1\n'.length)), parse(r.stdout));
});

test('a failing runner name writes nothing to $GITHUB_ENV', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'gh-env-')), 'env');
  writeFileSync(file, '');
  assert.notEqual(e2eEnv({ RUNNER_NAME: '', GITHUB_ENV: file }).status, 0);
  assert.equal(readFileSync(file, 'utf8'), '');
});

// Runs scripts/e2e-compose.sh with a fake docker that records its arguments.
function composeArgs(env, args = []) {
  const bin = mkdtempSync(join(tmpdir(), 'fake-docker-'));
  writeFileSync(join(bin, 'docker'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$ARGS_OUT"\n');
  chmodSync(join(bin, 'docker'), 0o755);
  execFileSync('sh', ['scripts/e2e-compose.sh', ...args], {
    env: { ...cleanEnv(), ...env, ARGS_OUT: join(bin, 'args'), PATH: `${bin}:${process.env.PATH}` },
  });
  return readFileSync(join(bin, 'args'), 'utf8').trim().split('\n');
}

test('e2e-compose.sh picks the env file from E2E_STACK, default test', () => {
  const base = ['compose', '--env-file'];
  const files = ['-f', 'compose.yml', '-f', 'compose.test.yml'];
  assert.deepEqual(composeArgs({}, ['down', '-v']), [...base, 'test/e2e/test.env', ...files, 'down', '-v']);
  assert.deepEqual(composeArgs({ E2E_STACK: 'bare' }, ['up']), [...base, 'test/e2e/bare.env', ...files, 'up']);
});

test('e2e-compose.sh rejects an unknown stack', () => {
  assert.throws(() => composeArgs({ E2E_STACK: '../x' }, ['up']));
});

// The env file path lives only in e2e-compose.sh; npm scripts and helpers.mjs go through it.
test('npm e2e scripts and helpers.mjs share one compose command', () => {
  const scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts;
  for (const [name, cmd] of Object.entries(scripts).filter(([n]) => n.startsWith('e2e'))) {
    assert.doesNotMatch(cmd, /--env-file|\.env\b/, `${name} repeats the env file`);
    if (/:(up|down|logs)$/.test(name)) assert.match(cmd, /scripts\/e2e-compose\.sh/, name);
    if (name.startsWith('e2e:bare')) assert.match(cmd, /E2E_STACK=bare /, name);
  }
  const helpers = readFileSync('test/e2e/helpers.mjs', 'utf8');
  assert.doesNotMatch(helpers, /--env-file|test\.env'/);
  assert.match(helpers, /scripts\/e2e-compose\.sh/);
});
