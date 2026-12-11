// Fake OpenAI-compatible LLM and fake Telegram Bot API for e2e tests.
// Markers in the lead text pick the LLM behavior: STUB_BAD_JSON, STUB_HTTP_500.
import { createServer } from 'node:http';

const calls = [];

function send(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  let body = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch { body = { raw }; }

  if (req.method === 'GET' && req.url === '/_calls') return send(res, 200, calls);

  if (req.method === 'POST' && req.url === '/v1/chat/completions') {
    calls.push({ kind: 'llm', auth: req.headers.authorization, body });
    const user = body.messages?.find((m) => m.role === 'user')?.content || '';
    if (user.includes('STUB_HTTP_500')) return send(res, 500, { error: 'stub failure' });
    const content = user.includes('STUB_BAD_JSON')
      ? 'Sure! This one looks hot to me.'
      : JSON.stringify({ priority: 'hot', reason: 'Stub: urgent heating problem.', draft: 'Hi, thanks for reaching out.\nA tech can come out soon.\n\nDana at Summit Ridge Heating & Air' });
    return send(res, 200, { choices: [{ index: 0, message: { role: 'assistant', content } }] });
  }

  if (req.method === 'POST' && req.url === '/api/chat.postMessage') {
    const text = String(body.text || '');
    const httpFailed = text.includes('STUB_SLACK_FAIL');
    const apiFailed = text.includes('STUB_SLACK_OK_FALSE');
    calls.push({ kind: 'slack', auth: req.headers.authorization, body, failed: httpFailed || apiFailed });
    if (httpFailed) return send(res, 500, { ok: false, error: 'stub slack failure' });
    if (apiFailed) return send(res, 200, { ok: false, error: 'not_in_channel' });
    return send(res, 200, { ok: true, channel: body.channel, ts: String(Date.now() / 1000) });
  }

  const tg = req.url.match(/^\/bot([^/]+)\/sendMessage$/);
  if (req.method === 'POST' && tg) {
    const failed = String(body.text || '').includes('STUB_TELEGRAM_FAIL');
    calls.push({ kind: 'telegram', token: tg[1], body, failed });
    if (failed) return send(res, 500, { ok: false, description: `stub telegram failure for bot${tg[1]}` });
    return send(res, 200, { ok: true, result: { message_id: calls.length } });
  }

  send(res, 404, { error: 'not found' });
}).listen(8080, () => console.log('stub listening on 8080'));
