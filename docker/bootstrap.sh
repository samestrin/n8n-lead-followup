#!/bin/sh
# Imports credentials and workflows on every start, then runs n8n.
# Fixed ids make the imports overwrite, so restarts are safe.
set -eu

HERE="$(dirname "$0")"
WORKFLOWS_DIR="${WORKFLOWS_DIR:-/workflows}"
FIRST_START_PORT="${N8N_FIRST_START_PORT:-5690}"
# What n8n 3.4.3 prints on import:credentials before its first start has created
# the data encryption key. Copied from the e2e stack's first start (EST-11016).
MISSING_KEY='No active encryption key found'

# One clear error, then wait: compose restarts the container (unless-stopped),
# and the wait keeps a broken setup from restarting in a fast loop.
fail() {
  echo "bootstrap: $*"
  sleep 10
  exit 1
}

# A public (https) URL exposes the missed-call webhook; the example password must not reach it.
# URL schemes are case-insensitive, so match the lowered URL.
case "$(printf '%s' "${WEBHOOK_URL:-}" | tr 'A-Z' 'a-z')" in
  https://*)
    if [ "${MISSED_CALL_PASSWORD:-}" = change-me ]; then
      fail "MISSED_CALL_PASSWORD is still change-me and N8N_PUBLIC_URL is https; set a long random password in .env"
    fi ;;
esac

umask 077
CREDS="$(mktemp)"
trap 'rm -f "$CREDS"' EXIT
node "$HERE/render-creds.mjs" > "$CREDS"

# In single-instance mode, import cannot activate workflows. Publish each one instead.
# A workflow with meta.requiresEnv is published only when all those env vars are set.
# Workflows without requiresEnv go first: optional ones call them as sub-workflows,
# and n8n only publishes a caller after its sub-workflow is published.
publish_all() {
  for f in $(node -e "
    const fs = require('fs');
    const dir = process.argv[1];
    const files = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).map((n) => dir + '/' + n);
    const optional = (f) => ((require(f).meta || {}).requiresEnv || []).length > 0;
    process.stdout.write(files.sort((a, b) => optional(a) - optional(b)).join(' '));
  " "$WORKFLOWS_DIR"); do
    id="$(node -e "process.stdout.write(require('$f').id)")"
    missing="$(node -e "const w=require('$f'); process.stdout.write(((w.meta&&w.meta.requiresEnv)||[]).filter(k=>!process.env[k]).join(' '))")"
    if [ -n "$missing" ]; then
      echo "bootstrap: not publishing $id (missing env: $missing)"
      n8n unpublish:workflow --id="$id" >/dev/null 2>&1 || true
      continue
    fi
    n8n publish:workflow --id="$id" || return 1
  done
}

# Only the missing-key error means "first start"; any other error stops here.
if ! OUT="$(n8n import:credentials --input="$CREDS" 2>&1)"; then
  printf '%s\n' "$OUT"
  case "$OUT" in
    *"$MISSING_KEY"*) ;;
    *) fail "import failed: credentials (n8n message above)" ;;
  esac
  # n8n 3.x creates its data encryption key on the first "n8n start".
  # On a fresh database: start once, wait until healthy, stop, import again.
  # This short start listens on a side port, so the container health check on
  # 5678 stays red until the real start below (5679 is the task runner broker).
  echo "bootstrap: first start, seeding the encryption key"
  N8N_PORT="$FIRST_START_PORT" n8n start &
  PID=$!
  i=0
  until node -e "fetch('http://localhost:$FIRST_START_PORT/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; do
    i=$((i + 1))
    if [ "$i" -gt 120 ]; then kill "$PID" 2>/dev/null || true; fail "n8n did not become healthy"; fi
    sleep 1
  done
  kill "$PID"
  wait "$PID" || true
  n8n import:credentials --input="$CREDS" || fail "import failed: credentials (n8n message above)"
else
  printf '%s\n' "$OUT"
fi
n8n import:workflow --separate --input="$WORKFLOWS_DIR" || fail "import failed: workflows (n8n message above)"
publish_all || fail "publish failed (n8n message above)"

rm -f "$CREDS"
exec n8n start
