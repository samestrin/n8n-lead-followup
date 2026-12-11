// Builds workflows/dist/*.json from workflows/src/*.json and src/*.js.
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { buildWorkflow } from '../src/build.js';
import { loadBusiness } from '../src/config.js';

const root = new URL('../', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');

const sources = Object.fromEntries(
  readdirSync(new URL('src/', root)).filter((f) => f.endsWith('.js')).map((f) => [f, read(`src/${f}`)]),
);
const business = loadBusiness();

for (const file of readdirSync(new URL('workflows/src/', root)).filter((f) => f.endsWith('.json'))) {
  const built = buildWorkflow(JSON.parse(read(`workflows/src/${file}`)), sources, business);
  writeFileSync(new URL(`workflows/dist/${file}`, root), JSON.stringify(built, null, 2) + '\n');
  console.log(`built workflows/dist/${file}`);
}
