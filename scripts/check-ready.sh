#!/bin/sh
# Run right after `docker compose up -d --wait`. "Healthy" must mean the
# workflows are imported and published, so the missed-call webhook must answer
# at once: 401 (basic auth required), never 404 (workflow not loaded).
# Usage: scripts/check-ready.sh [base-url]
set -eu
BASE="${1:-http://localhost:${N8N_HOST_PORT:-5678}}"
code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/webhook/missed-call")"
if [ "$code" != "401" ]; then
  echo "check-ready: missed-call webhook answered $code right after healthy (want 401)" >&2
  exit 1
fi
echo "check-ready: ok (401)"
