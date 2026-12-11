import { readFileSync } from 'node:fs';

const REQUIRED = ['name', 'services', 'serviceArea', 'hours', 'signOff', 'fromEmail'];

export function loadBusiness(
  data = JSON.parse(readFileSync(new URL('../config/business.json', import.meta.url), 'utf8')),
) {
  const missing = REQUIRED.filter((k) => !data[k]);
  if (missing.length) throw new Error(`business config missing: ${missing.join(', ')}`);
  return data;
}
