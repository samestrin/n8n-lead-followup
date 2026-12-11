import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { scoreEval, parseCases } from '../../src/eval.js';

const cases = [
  { id: 'a', expected: 'hot' },
  { id: 'b', expected: 'warm' },
  { id: 'c', expected: 'cold' },
  { id: 'd', expected: 'hot' },
];

test('scoreEval counts accuracy, misses, needs_review and a confusion table', () => {
  const r = scoreEval(cases, [
    { id: 'a', priority: 'hot' },
    { id: 'b', priority: 'hot' },
    { id: 'c', priority: 'cold' },
    { id: 'd', priority: null },
  ]);
  assert.equal(r.total, 4);
  assert.equal(r.correct, 2);
  assert.equal(r.accuracy, 0.5);
  assert.equal(r.needsReview, 1);
  assert.deepEqual(r.misses, [
    { id: 'b', expected: 'warm', got: 'hot' },
    { id: 'd', expected: 'hot', got: 'needs_review' },
  ]);
  assert.equal(r.confusion.warm.hot, 1);
  assert.equal(r.confusion.hot.needs_review, 1);
});

test('scoreEval treats a missing prediction as needs_review', () => {
  const r = scoreEval(cases.slice(0, 1), []);
  assert.equal(r.correct, 0);
  assert.equal(r.needsReview, 1);
});

test('scoreEval on no cases is zero, not NaN', () => {
  assert.equal(scoreEval([], []).accuracy, 0);
});

test('parseCases reads JSONL and checks each case', () => {
  const text = '{"id":"x","expected":"hot","lead":{"source":"form","name":"A","email":"a@b.co","message":"m"}}\n\n';
  assert.equal(parseCases(text).length, 1);
  assert.throws(() => parseCases('{"id":"x","expected":"spicy","lead":{}}'), /line 1/);
  assert.throws(() => parseCases('not json'), /line 1/);
  assert.throws(() => parseCases('{"id":"x","expected":"hot"}'), /lead/);
});

test('the eval set has 22 unique, valid cases with every priority', () => {
  const all = parseCases(readFileSync(new URL('../../eval/leads.jsonl', import.meta.url), 'utf8'));
  assert.equal(all.length, 22);
  assert.equal(new Set(all.map((c) => c.id)).size, all.length);
  for (const id of ['hot-smoking-furnace', 'cold-smoking-furnace-out-of-area']) {
    assert.ok(all.some((c) => c.id === id), `missing ${id}`);
  }
  for (const p of ['hot', 'warm', 'cold']) {
    assert.ok(all.filter((c) => c.expected === p).length >= 5, `fewer than 5 ${p}`);
  }
});
