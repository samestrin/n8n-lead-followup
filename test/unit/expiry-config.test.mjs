import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../../', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');

test('expiry: init.sql re-adds the status check with expired, safe to run on every start', () => {
  const sql = read('db/init.sql');
  const drop = sql.indexOf('DROP CONSTRAINT IF EXISTS leads_status_check');
  const add = sql.indexOf('ADD CONSTRAINT leads_status_check');
  assert.ok(drop > 0 && add > drop, 'drop then add leads_status_check');
  assert.match(sql.slice(add), /CHECK \(status IN \([^)]*'expired'[^)]*\)\)/);
});

test('expiry: compose passes APPROVAL_WAIT_SECONDS to n8n with a 7-day default', () => {
  assert.match(read('compose.yml'), /^\s+APPROVAL_WAIT_SECONDS: \$\{APPROVAL_WAIT_SECONDS:-604800\}$/m);
  assert.match(read('.env.example'), /^APPROVAL_WAIT_SECONDS=604800$/m);
});

test('expiry: the e2e stack sets a short wait', () => {
  const seconds = Number(read('test/e2e/test.env').match(/^APPROVAL_WAIT_SECONDS=(\d+)$/m)?.[1]);
  assert.ok(seconds > 0 && seconds <= 120, `short wait in test.env, got ${seconds}`);
});
