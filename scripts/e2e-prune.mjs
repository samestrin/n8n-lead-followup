// Removes CI e2e stacks a cancelled run left on the host: compose projects
// named n8n-lead-followup-ci-* (see scripts/e2e-env.sh) whose newest container
// is over 2 hours old, with their volumes and network. Projects are matched by
// name prefix only, so other repos' stacks on a shared host are never touched.
// Usage: node scripts/e2e-prune.mjs
import { spawnSync } from 'node:child_process';

const PREFIX = 'n8n-lead-followup-ci-';
const MAX_AGE_MS = 2 * 60 * 60 * 1000;
const LABEL = 'com.docker.compose.project';

function docker(args, { gone = false } = {}) {
  const r = spawnSync('docker', args, { encoding: 'utf8' });
  if (r.error) throw r.error;
  // The other e2e job may have removed the same stack a moment ago.
  if (r.status !== 0 && !(gone && /no such/i.test(r.stderr))) {
    process.stderr.write(r.stderr);
    throw new Error(`docker ${args.join(' ')} exited ${r.status}`);
  }
  return r.stdout.split('\n').filter(Boolean);
}

const ids = docker(['ps', '-a', '-q', '--filter', `label=${LABEL}`]);
const newest = new Map();
if (ids.length) {
  const format = `{{.Id}}\t{{index .Config.Labels "${LABEL}"}}\t{{.Created}}`;
  for (const line of docker(['inspect', '--format', format, ...ids], { gone: true })) {
    const [, project, created] = line.split('\t');
    if (!project.startsWith(PREFIX)) continue;
    // An unreadable time (NaN) keeps the stack: never remove what cannot be aged.
    newest.set(project, Math.max(newest.get(project) ?? -Infinity, Date.parse(created)));
  }
}

for (const [project, created] of newest) {
  if (!(Date.now() - created > MAX_AGE_MS)) continue;
  console.log(`e2e-prune: removing ${project}, last container created ${new Date(created).toISOString()}`);
  const filter = ['--filter', `label=${LABEL}=${project}`];
  const containers = docker(['ps', '-a', '-q', ...filter]);
  if (containers.length) docker(['rm', '-f', '-v', ...containers], { gone: true });
  for (const kind of ['volume', 'network']) {
    const names = docker([kind, 'ls', '-q', ...filter]);
    if (names.length) docker([kind, 'rm', ...names], { gone: true });
  }
}
