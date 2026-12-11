// Runs the labelled leads through the live model with the same prompt and parser
// the workflow uses, then prints accuracy.
// Usage: LLM_BASE_URL=... LLM_API_KEY=... LLM_MODEL=... npm run eval
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { buildMessages, extractContent, parseAiReply, replyChannel } from '../src/ai.js';
import { loadBusiness } from '../src/config.js';
import { parseCases, scoreEval } from '../src/eval.js';

const { LLM_BASE_URL, LLM_API_KEY, LLM_MODEL = 'glm-5.3-flash' } = process.env;
if (!LLM_BASE_URL || !LLM_API_KEY) {
  console.error('Set LLM_BASE_URL and LLM_API_KEY (and optionally LLM_MODEL).');
  process.exit(2);
}

const business = loadBusiness();
const cases = parseCases(readFileSync(new URL('leads.jsonl', import.meta.url), 'utf8'));

async function predict(c) {
  const started = Date.now();
  try {
    const res = await fetch(`${LLM_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${LLM_API_KEY}` },
      body: JSON.stringify({ model: LLM_MODEL, messages: buildMessages(c.lead, business), temperature: 0.2 }),
      signal: AbortSignal.timeout(60000),
    });
    const r = parseAiReply(extractContent(await res.json()), null, replyChannel(c.lead), c.lead.message);
    return { id: c.id, priority: r.priority, status: r.status, error: r.error, ms: Date.now() - started };
  } catch (e) {
    return { id: c.id, priority: null, status: 'needs_review', error: e.message, ms: Date.now() - started };
  }
}

const predictions = [];
for (let i = 0; i < cases.length; i += 4) {
  predictions.push(...(await Promise.all(cases.slice(i, i + 4).map(predict))));
}

const score = scoreEval(cases, predictions);
console.log(`model: ${LLM_MODEL}`);
console.log('id'.padEnd(22), 'expected'.padEnd(9), 'got'.padEnd(13), 'ms');
for (const c of cases) {
  const p = predictions.find((x) => x.id === c.id);
  const got = p.priority || 'needs_review';
  console.log(c.id.padEnd(22), c.expected.padEnd(9), got.padEnd(13), String(p.ms).padStart(5), got === c.expected ? '' : '  <-- miss', p.error ? ` (${p.error})` : '');
}
console.log(`\naccuracy: ${score.correct}/${score.total} = ${(score.accuracy * 100).toFixed(0)}%  needs_review: ${score.needsReview}`);

mkdirSync(new URL('results/', import.meta.url), { recursive: true });
const out = new URL(`results/${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url);
writeFileSync(out, JSON.stringify({ model: LLM_MODEL, score, predictions }, null, 2));
console.log(`saved ${out.pathname}`);
