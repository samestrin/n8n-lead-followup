#!/bin/sh
# The one docker compose command for the e2e stacks. E2E_STACK picks the env
# file: test (default, full stack) or bare (no lead inbox, no Slack). Project
# name and host ports come from the environment (see scripts/e2e-env.sh).
# Usage: [E2E_STACK=bare] scripts/e2e-compose.sh up -d --wait
set -eu
stack="${E2E_STACK:-test}"
case "$stack" in
  test | bare) ;;
  *)
    echo "e2e-compose: E2E_STACK must be test or bare (got '$stack')" >&2
    exit 1
    ;;
esac
exec docker compose --env-file "test/e2e/$stack.env" -f compose.yml -f compose.test.yml "$@"
