#!/usr/bin/env bash
# Run all offline tests for the team-tooling recipe. Exits non-zero on any failure.
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
failures=0

run() {
    local label="$1"
    shift
    echo "== $label"
    if "$@"; then
        echo "   ok"
    else
        echo "   FAILED" >&2
        failures=$((failures + 1))
    fi
}

run "bash offline tests" bash "$here/team-agent_test.sh"
run "lifecycle unit tests" bash -c 'cd "$1" && shift && exec "$@"' _ "$here" \
    python3 -m unittest team_agent_lifecycle_test -v
run "status unit tests" node --experimental-strip-types --no-warnings --test \
    "$here/team-agent_status_test.mjs"

if (( failures > 0 )); then
    echo "$failures test group(s) FAILED" >&2
    exit 1
fi
echo "all tests passed"
