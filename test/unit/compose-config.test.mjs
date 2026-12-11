import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

// Resolves compose.yml with the example env file, as an owner's first start would.
// CI (CI=true) must have docker; elsewhere the check is skipped without it.
const hasDocker = spawnSync('docker', ['compose', 'version']).status === 0;
const skip = !hasDocker && !process.env.CI && 'docker compose is not installed';

function n8nEnv(extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^N8N_|^COMPOSE_/.test(k)));
  const r = spawnSync('docker', ['compose', '--env-file', '.env.example', '-f', 'compose.yml', 'config', '--format', 'json'], {
    env: { ...env, ...extra }, encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout).services.n8n.environment;
}

test('N8N_SECURE_COOKIE defaults to false and LAN proxy hops stay 0', { skip }, () => {
  const env = n8nEnv();
  assert.equal(env.N8N_SECURE_COOKIE, 'false');
  assert.equal(env.N8N_PROXY_HOPS, '0');
  assert.equal(env.WEBHOOK_URL, 'http://localhost:5678/');
});

test('N8N_SECURE_COOKIE=true and N8N_PROXY_HOPS=1 reach n8n', { skip }, () => {
  const env = n8nEnv({ N8N_SECURE_COOKIE: 'true', N8N_PROXY_HOPS: '1', N8N_PUBLIC_URL: 'https://n8n.example.com/' });
  assert.equal(env.N8N_SECURE_COOKIE, 'true');
  assert.equal(env.N8N_PROXY_HOPS, '1');
  assert.equal(env.WEBHOOK_URL, 'https://n8n.example.com/');
});

test('compose.yml takes the cookie flag and proxy hops from env', () => {
  const text = readFileSync('compose.yml', 'utf8');
  assert.match(text, /N8N_SECURE_COOKIE: \$\{N8N_SECURE_COOKIE:-false\}/);
  assert.match(text, /N8N_PROXY_HOPS: \$\{N8N_PROXY_HOPS:-0\}/);
  assert.doesNotMatch(text, /N8N_SECURE_COOKIE: "false"/);
});

test('.env.example documents the HTTPS settings', () => {
  const text = readFileSync('.env.example', 'utf8');
  assert.match(text, /^N8N_SECURE_COOKIE=false$/m);
  assert.match(text, /^N8N_PROXY_HOPS=0$/m);
  assert.match(text, /# N8N_PUBLIC_URL=https:\/\//);
  assert.match(text, /long random/i);
});
