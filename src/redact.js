// Removes credentials before provider errors are persisted or logged.
// No imports: this file is also copied into an n8n Code node.

function textOf(value) {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack || value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function patternFor(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function redact(value, secrets = []) {
  let text = textOf(value);
  const configured = secrets
    .filter((secret) => secret !== null && secret !== undefined && String(secret).length > 0)
    .map(String)
    .sort((a, b) => b.length - a.length);
  for (const secret of configured) text = text.replace(new RegExp(patternFor(secret), 'g'), '[REDACTED]');
  return text
    .replace(/(\/bot)\d{5,}:[A-Za-z0-9_-]{20,}/g, '$1[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]');
}

export function redactDelivery(delivery, secrets = []) {
  if (delivery.error === undefined) return { ...delivery };
  return { ...delivery, error: redact(delivery.error, secrets) };
}
