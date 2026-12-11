// Scores model priorities against the labelled eval set.

const PRIORITIES = ['hot', 'warm', 'cold'];

export function parseCases(text) {
  return text.split('\n').map((line, i) => [line.trim(), i + 1]).filter(([l]) => l).map(([line, n]) => {
    let c;
    try {
      c = JSON.parse(line);
    } catch {
      throw new Error(`eval line ${n}: not valid JSON`);
    }
    if (!c.id || !PRIORITIES.includes(c.expected)) throw new Error(`eval line ${n}: needs id and expected hot|warm|cold`);
    if (!c.lead || typeof c.lead !== 'object') throw new Error(`eval line ${n}: needs a lead object`);
    return c;
  });
}

export function scoreEval(cases, predictions) {
  const byId = new Map(predictions.map((p) => [p.id, p.priority]));
  const confusion = {};
  const misses = [];
  let correct = 0;
  let needsReview = 0;

  for (const c of cases) {
    const got = byId.get(c.id) || 'needs_review';
    if (got === 'needs_review') needsReview += 1;
    confusion[c.expected] ??= {};
    confusion[c.expected][got] = (confusion[c.expected][got] || 0) + 1;
    if (got === c.expected) correct += 1;
    else misses.push({ id: c.id, expected: c.expected, got });
  }

  return {
    total: cases.length,
    correct,
    accuracy: cases.length ? correct / cases.length : 0,
    needsReview,
    confusion,
    misses,
  };
}
