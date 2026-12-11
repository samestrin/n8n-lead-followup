#!/bin/sh
# Gives each CI job its e2e project name and host ports. A runner name ending
# in -1 or -2 is a self-hosted runner: each gets its own name and ports, so two
# jobs on one host can run their stacks at once. Any other name is a
# GitHub-hosted VM, which runs one job, so it gets the default ports. A runner
# runs one job at a time, so the values are fixed per runner (no free-port
# probing).
# Prints KEY=VALUE lines; in CI also appends them to $GITHUB_ENV so every later
# step of the job sees them.
# Usage: RUNNER_NAME=host-1 scripts/e2e-env.sh
set -eu
case "${RUNNER_NAME:-}" in
  '')
    echo "e2e-env: RUNNER_NAME is not set" >&2
    exit 1
    ;;
  *-1) n=1 ;;
  *-2) n=2 ;;
  *) n=hosted ;;
esac
if [ "$n" = hosted ]; then
  ports="N8N_HOST_PORT=5678
MAILPIT_HOST_PORT=18025
STUB_HOST_PORT=18080
GREENMAIL_HOST_PORT=13025"
else
  base=$((20000 + n * 1000))
  ports="N8N_HOST_PORT=$((base + 1))
MAILPIT_HOST_PORT=$((base + 2))
STUB_HOST_PORT=$((base + 3))
GREENMAIL_HOST_PORT=$((base + 4))"
fi
values="COMPOSE_PROJECT_NAME=n8n-lead-followup-ci-$n
$ports"
echo "$values"
if [ -n "${GITHUB_ENV:-}" ]; then
  echo "$values" >> "$GITHUB_ENV"
fi
