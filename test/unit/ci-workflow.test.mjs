import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Text checks on .github/workflows/ci.yml (no YAML parser in the repo).
const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
const jobs = Object.fromEntries(ci.split(/^jobs:\n/m)[1].split(/^(?=  [\w-]+:\n)/m)
  .map((block) => [block.match(/^ {2}([\w-]+):/)[1], block]));
const E2E_JOBS = ['e2e', 'e2e-bare'];

test('all three jobs run at once: no concurrency group, no needs chain', () => {
  assert.deepEqual(Object.keys(jobs).sort(), ['e2e', 'e2e-bare', 'unit']);
  assert.doesNotMatch(ci, /^concurrency:/m);
  for (const [name, block] of Object.entries(jobs)) {
    assert.doesNotMatch(block, /^\s+needs:/m, `${name} waits on another job`);
    assert.match(block, /^    runs-on: ubuntu-latest$/m, name);
  }
});

test('each e2e job takes its project name and ports from scripts/e2e-env.sh before compose', () => {
  for (const name of E2E_JOBS) {
    const block = jobs[name];
    const env = block.indexOf('scripts/e2e-env.sh');
    assert.ok(env > 0, `${name} does not run scripts/e2e-env.sh`);
    const compose = block.search(/npm run e2e(:bare)?:(down|up)/);
    assert.ok(env < compose, `${name} runs compose before scripts/e2e-env.sh`);
  }
});

test('each e2e job first removes this repo\'s stale stacks, before env and compose', () => {
  for (const name of E2E_JOBS) {
    const steps = jobs[name].split(/\n\s+- /).slice(1);
    const first = steps.findIndex((s) => !/^uses: actions\/(checkout|setup-node)@/.test(s));
    assert.match(steps[first], /run: node scripts\/e2e-prune\.mjs$/, `${name}: first step after setup`);
  }
});

test('each e2e job checks readiness after up and always removes its stack', () => {
  for (const name of E2E_JOBS) {
    const block = jobs[name];
    const up = block.search(/npm run e2e(:bare)?:up/);
    assert.ok(up > 0 && block.indexOf('scripts/check-ready.sh') > up, `${name}: check-ready after up`);
    assert.match(block, /- if: always\(\)\n\s+run: npm run e2e(:bare)?:down\n/, `${name}: down under always()`);
  }
  // e2e:down is `down -v`, so the volumes go too.
  const scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts;
  assert.match(scripts['e2e:down'], /down -v$/);
  assert.match(scripts['e2e:bare:down'], /down -v$/);
});

test('no fixed host port or compose command in the workflow', () => {
  for (const port of ['5678', '18025', '18080', '13025']) {
    assert.ok(!ci.includes(port), `ci.yml uses default port ${port}`);
  }
  assert.doesNotMatch(ci, /docker compose|--env-file/, 'compose goes through scripts/e2e-compose.sh');
  // The eval smoke step and the Slack check read the stub port from the job env.
  assert.match(jobs.e2e, /LLM_BASE_URL: http:\/\/localhost:\$\{\{ env\.STUB_HOST_PORT \}\}\/v1/);
  assert.match(jobs['e2e-bare'], /localhost:\$STUB_HOST_PORT\/_calls/);
});
