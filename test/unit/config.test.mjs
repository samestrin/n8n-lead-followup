import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadBusiness } from '../../src/config.js';

test('business config has every field the prompt and email need', () => {
  const b = loadBusiness();
  for (const key of ['name', 'services', 'serviceArea', 'hours', 'signOff', 'fromEmail']) {
    assert.ok(b[key], `missing ${key}`);
  }
  assert.ok(Array.isArray(b.services) && b.services.length > 0);
  assert.match(b.fromEmail, /^[^@\s]+@[^@\s]+\.[^@\s]+$/);
});

test('loadBusiness rejects a config with a missing field', () => {
  assert.throws(() => loadBusiness({ name: 'X' }), /missing/);
});
