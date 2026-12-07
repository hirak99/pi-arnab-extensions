#!/usr/bin/env bash
# Offline tests for team-agent and pi-session-lock. No real tmux or Pi is invoked.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"
background_pid=""
cleanup() {
    if [[ -n "$background_pid" ]]; then
        kill "$background_pid" 2>/dev/null || true
        wait "$background_pid" 2>/dev/null || true
    fi
    rm -rf "$tmp"
}
trap cleanup EXIT

mkdir -p "$tmp/run" "$tmp/work"
cat >"$tmp/agents.conf" <<EOF
running-agent|session-running|$tmp/work|agents
stopped-agent|session-stopped|$tmp/work|agents
unknown-agent|session-unknown|$tmp/work|agents
windowed-agent|session-windowed|$tmp/work|windowed
EOF

cat >"$tmp/fake-node" <<'EOF'
#!/usr/bin/env bash
session="${@: -2:1}"
case "$session" in
    session-running) echo 'running|fixture process and pane are live' ;;
    session-stopped) echo 'stopped|fixture process is absent' ;;
    session-unknown) echo 'unknown|fixture is inconsistent' ;;
    session-windowed) echo 'stopped|fixture process is absent' ;;
    session-fresh) echo 'unknown|no matching team registration exists' ;;
    session-registered) echo 'stopped|no registered Pi process is running' ;;
    *) echo 'unknown|unexpected fixture session' ;;
esac
EOF
chmod +x "$tmp/fake-node"

cat >"$tmp/fake-tmux" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_TMUX_LOG"
case "$1" in
    has-session) [[ "$3" == "windowed" ]] ;;
    list-windows) printf '%s\n' "${FAKE_TMUX_EXISTING_WINDOW:-existing}" ;;
    new-session|new-window) exit 0 ;;
esac
EOF
chmod +x "$tmp/fake-tmux"

export TEAM_AGENT_CONFIG="$tmp/agents.conf"
export TEAM_AGENT_RUN_DIR="$tmp/run"
export TEAM_AGENT_STATUS_HELPER="$tmp/unused-status-helper"
export TEAM_AGENT_START_WAIT_SECONDS=0
export NODE_BIN="$tmp/fake-node"
export TMUX_BIN="$tmp/fake-tmux"
export FAKE_TMUX_LOG="$tmp/tmux.log"

running_output="$("$root/bin/team-agent" start running-agent)"
[[ "$running_output" == running-agent\|already-running\|* ]]
[[ ! -e "$FAKE_TMUX_LOG" ]]

if "$root/bin/team-agent" start unknown-agent >/dev/null 2>&1; then
    echo "unknown agent unexpectedly started" >&2
    exit 1
else
    [[ $? -eq 3 ]]
fi
[[ ! -e "$FAKE_TMUX_LOG" ]]

stopped_output="$("$root/bin/team-agent" start stopped-agent)"
[[ "$stopped_output" == stopped-agent\|start-requested\|* ]]
grep -q 'new-session -d -s agents' "$FAKE_TMUX_LOG"
grep -q 'session-stopped' "$FAKE_TMUX_LOG"

windowed_output="$("$root/bin/team-agent" start windowed-agent)"
[[ "$windowed_output" == windowed-agent\|start-requested\|* ]]
grep -q 'new-window -d -t windowed: -n windowed-agent' "$FAKE_TMUX_LOG"
grep -q 'session-windowed' "$FAKE_TMUX_LOG"

set +e
start_all_output="$("$root/bin/team-agent" start-all 2>&1)"
start_all_rc=$?
set -e
[[ $start_all_rc -eq 1 ]]
grep -q '^running-agent|already-running|' <<<"$start_all_output"
grep -q '^stopped-agent|start-requested|' <<<"$start_all_output"
grep -q '^unknown-agent|unknown|' <<<"$start_all_output"
grep -q '^windowed-agent|start-requested|' <<<"$start_all_output"

set +e
FAKE_TMUX_EXISTING_WINDOW=windowed-agent "$root/bin/team-agent" start windowed-agent >/dev/null 2>&1
duplicate_window_rc=$?
set -e
[[ $duplicate_window_rc -eq 3 ]]

status_output="$("$root/bin/team-agent" status stopped-agent)"
[[ "$status_output" == stopped-agent\|stopped\|* ]]
"$root/bin/team-agent" require-running running-agent >/dev/null
set +e
"$root/bin/team-agent" require-running stopped-agent >/dev/null
require_stopped_rc=$?
"$root/bin/team-agent" require-running unknown-agent >/dev/null
require_unknown_rc=$?
set -e
[[ $require_stopped_rc -eq 1 ]]
[[ $require_unknown_rc -eq 1 ]]
list_output="$("$root/bin/team-agent" list)"
grep -q '^running-agent|running|' <<<"$list_output"
grep -q '^stopped-agent|stopped|' <<<"$list_output"
grep -q '^unknown-agent|unknown|' <<<"$list_output"

# Exercise the real TeamStore import against a fixture, never the live registry.
mkdir -p "$tmp/team/agents"
cat >"$tmp/team/agents/00000000-0000-4000-8000-000000000001.json" <<EOF
{"agent_id":"00000000-0000-4000-8000-000000000001","instance_id":"00000000-0000-4000-8000-000000000011","name":"Fixture","duties":"Offline test","session_id":"session-running","cwd":"$tmp/work","pid":999999999,"status":"inactive","transport":{"type":"none"},"registered_at":"2026-11-24T06:00:00.000Z","last_seen_at":"2026-11-24T06:00:00.000Z","responsibilities_revision":1,"responsibilities_updated_at":"2026-11-24T06:00:00.000Z"}
EOF
cli_output="$(PI_TEAM_DIR="$tmp/team" "$root/bin/team-agent-status.mjs" session-running "$tmp/work")"
[[ "$cli_output" == stopped\|* ]]

cat >"$tmp/fake-pi" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >"$FAKE_PI_ARGS"
touch "$FAKE_PI_STARTED"
exec sleep 30
EOF
chmod +x "$tmp/fake-pi"
export FAKE_PI_ARGS="$tmp/pi.args"
export FAKE_PI_STARTED="$tmp/pi.started"

TEAM_AGENT_RUN_DIR="$tmp/run" PI_BIN="$tmp/fake-pi" \
    "$root/bin/pi-session-lock" session-stopped "$tmp/work" &
background_pid=$!
for _ in {1..50}; do
    [[ -e "$FAKE_PI_STARTED" ]] && break
    sleep 0.05
done
[[ -e "$FAKE_PI_STARTED" ]]
grep -q -- '--session session-stopped' "$FAKE_PI_ARGS"

set +e
TEAM_AGENT_RUN_DIR="$tmp/run" PI_BIN=/bin/true \
    "$root/bin/pi-session-lock" session-stopped "$tmp/work" >/dev/null 2>&1
second_rc=$?
set -e
[[ $second_rc -eq 75 ]]

kill "$background_pid"
wait "$background_pid" 2>/dev/null || true
background_pid=""
TEAM_AGENT_RUN_DIR="$tmp/run" PI_BIN=/bin/true \
    "$root/bin/pi-session-lock" session-stopped "$tmp/work"

# First launch of a cloned agent: bootstrap arguments reach Pi in order.
mkdir -p "$tmp/bootstrap/fresh-agent"
printf 'claude-bridge' >"$tmp/bootstrap/fresh-agent/provider"
printf 'claude-sonnet-5-5' >"$tmp/bootstrap/fresh-agent/model"
printf 'high' >"$tmp/bootstrap/fresh-agent/thinking"
printf -- '- register me\nsecond line' >"$tmp/bootstrap/fresh-agent/prompt.txt"
cat >"$tmp/fake-pi-quick" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$@" >"$FAKE_PI_ARGS"
EOF
chmod +x "$tmp/fake-pi-quick"
TEAM_AGENT_RUN_DIR="$tmp/run" PI_BIN="$tmp/fake-pi-quick" \
    "$root/bin/pi-session-lock" session-fresh "$tmp/work" --bootstrap "$tmp/bootstrap/fresh-agent"
expected_args=$'--session-id\nsession-fresh\n--provider\nclaude-bridge\n--model\nclaude-sonnet-5-5\n--thinking\nhigh\n--\n- register me\nsecond line'
[[ "$(<"$FAKE_PI_ARGS")" == "$expected_args" ]]
set +e
"$root/bin/pi-session-lock" session-fresh "$tmp/work" --bootstrap "$tmp/missing" >/dev/null 2>&1
bad_bootstrap_rc=$?
set -e
[[ $bad_bootstrap_rc -eq 2 ]]

# team-agent start: only the exact "no registration" state may bootstrap-launch.
cat >"$tmp/fresh.conf" <<EOF
fresh-agent|session-fresh|$tmp/work|agents
registered-agent|session-registered|$tmp/work|agents
unknown-agent|session-unknown|$tmp/work|agents
EOF
: >"$FAKE_TMUX_LOG"
export TEAM_AGENT_BOOTSTRAP_DIR="$tmp/bootstrap" TEAM_AGENT_BOOTSTRAP_WAIT_SECONDS=0
fresh_output="$(TEAM_AGENT_CONFIG="$tmp/fresh.conf" "$root/bin/team-agent" start fresh-agent)"
[[ "$fresh_output" == fresh-agent\|start-requested\|* ]]
grep -q -- "session-fresh.*--bootstrap.*bootstrap/fresh-agent" "$FAKE_TMUX_LOG"
[[ -d "$tmp/bootstrap/fresh-agent" ]]

mkdir -p "$tmp/bootstrap/registered-agent" "$tmp/bootstrap/unknown-agent"
: >"$FAKE_TMUX_LOG"
TEAM_AGENT_CONFIG="$tmp/fresh.conf" "$root/bin/team-agent" start registered-agent >/dev/null
[[ ! -e "$tmp/bootstrap/registered-agent" ]]
grep -q 'session-registered' "$FAKE_TMUX_LOG"
if grep -q -- '--bootstrap' "$FAKE_TMUX_LOG"; then
    echo 'registered agent unexpectedly used bootstrap launch' >&2
    exit 1
fi
: >"$FAKE_TMUX_LOG"
set +e
TEAM_AGENT_CONFIG="$tmp/fresh.conf" "$root/bin/team-agent" start unknown-agent >/dev/null 2>&1
bootstrap_unknown_rc=$?
set -e
[[ $bootstrap_unknown_rc -eq 3 ]]
[[ -d "$tmp/bootstrap/unknown-agent" ]]
[[ ! -s "$FAKE_TMUX_LOG" ]]
unset TEAM_AGENT_BOOTSTRAP_DIR TEAM_AGENT_BOOTSTRAP_WAIT_SECONDS

# boot/team-agent-wait-online: NetworkManager wait, HTTPS probe, skip when absent.
cat >"$tmp/fake-nm-online" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_NM_LOG"
exit "${FAKE_NM_RC:-0}"
EOF
cat >"$tmp/fake-curl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_CURL_LOG"
exit "${FAKE_CURL_RC:-0}"
EOF
chmod +x "$tmp/fake-nm-online" "$tmp/fake-curl"
export FAKE_NM_LOG="$tmp/nm.log" FAKE_CURL_LOG="$tmp/curl.log"
online_env=(
    NM_ONLINE_BIN="$tmp/fake-nm-online"
    CURL_BIN="$tmp/fake-curl"
    TEAM_AGENT_NETWORK_WAIT_SECONDS=1
)
env "${online_env[@]}" "$root/boot/team-agent-wait-online" >/dev/null
grep -q -- '-q -t 1' "$FAKE_NM_LOG"
grep -q -- '--retry-max-time 1' "$FAKE_CURL_LOG"
set +e
FAKE_NM_RC=1 env "${online_env[@]}" "$root/boot/team-agent-wait-online" >/dev/null 2>&1
nm_failure_rc=$?
set -e
[[ $nm_failure_rc -eq 1 ]]
[[ "$(wc -l <"$FAKE_CURL_LOG")" -eq 1 ]]
set +e
FAKE_CURL_RC=1 env "${online_env[@]}" "$root/boot/team-agent-wait-online" >/dev/null 2>&1
curl_failure_rc=$?
set -e
[[ $curl_failure_rc -eq 1 ]]
set +e
TEAM_AGENT_NETWORK_WAIT_SECONDS=0 "$root/boot/team-agent-wait-online" >/dev/null 2>&1
invalid_wait_rc=$?
set -e
[[ $invalid_wait_rc -eq 2 ]]
: >"$FAKE_CURL_LOG"
set +e
nm_skip_output="$(env "${online_env[@]}" NM_ONLINE_BIN=/nonexistent/nm-online "$root/boot/team-agent-wait-online" 2>&1)"
nm_skip_rc=$?
set -e
[[ $nm_skip_rc -eq 0 ]]
grep -q 'skipping the NetworkManager wait' <<<"$nm_skip_output"
grep -q -- '--retry-max-time 1' "$FAKE_CURL_LOG"
grep -q '^ExecStartPre=.*team-agent-wait-online$' "$root/boot/pi-team-agents.service.example"
grep -q 'sleep 60' "$root/boot/pi-team-agents.service.example"
grep -q 'require-running' "$root/boot/pi-team-agents.service.example"
grep -q '^TimeoutStartSec=360$' "$root/boot/pi-team-agents.service.example"
grep -q '^Environment=COLORTERM=truecolor$' "$root/boot/pi-team-agents.service.example"

if grep -q 'pipe-pane' "$FAKE_TMUX_LOG"; then
    echo 'launcher unexpectedly enabled continuous pane logging' >&2
    exit 1
fi


# --- team-agent stop: graceful exit only, fail-closed, no signals. ---
stop_tmp="$tmp/stop"
mkdir -p "$stop_tmp/state"
cat >"$stop_tmp/agents.conf" <<EOF
stoppable-agent|session-stoppable|$tmp/work|agents
stubborn-agent|session-stubborn|$tmp/work|agents
already-agent|session-already|$tmp/work|agents
broken-agent|session-broken|$tmp/work|agents
EOF

cat >"$stop_tmp/fake-node" <<'EOF'
#!/usr/bin/env bash
session="${@: -2:1}"
transport=0
if [[ "$*" == *--transport* ]]; then
    # transport mode appends --transport, so the session id is third from last
    transport=1
    session="${@: -3:1}"
fi
case "$session" in
    session-stoppable)
        if [[ -e "$STOP_STATE_DIR/stoppable-stopped" ]]; then
            echo 'stopped|fixture process is absent'
        elif (( transport )); then
            echo 'tmux|%501|'
        else
            echo 'running|fixture process and pane are live'
        fi
        ;;
    session-stubborn)
        if (( transport )); then echo 'tmux|%502|'; else echo 'running|fixture process and pane are live'; fi
        ;;
    session-already) echo 'stopped|fixture process is absent' ;;
    session-broken) echo 'unknown|fixture is inconsistent' ;;
    *) echo 'unknown|unexpected stop fixture session' ;;
esac
EOF
chmod +x "$stop_tmp/fake-node"

cat >"$stop_tmp/fake-tmux" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_STOP_TMUX_LOG"
case "$1" in
    display-message) echo '%501' ;;
    send-keys)
        # Ctrl+D ends the cooperative fixture; the stubborn one never exits.
        if [[ "${@: -1}" == C-d ]]; then
            touch "$STOP_STATE_DIR/stoppable-stopped"
        fi
        ;;
esac
EOF
chmod +x "$stop_tmp/fake-tmux"

export STOP_STATE_DIR="$stop_tmp/state"
export FAKE_STOP_TMUX_LOG="$stop_tmp/tmux.log"
export TEAM_AGENT_STOP_EXIT_WAIT_SECONDS=0
export TEAM_AGENT_STOP_INTERRUPT_WAIT_SECONDS=0

stop_env=(
    TEAM_AGENT_CONFIG="$stop_tmp/agents.conf"
    NODE_BIN="$stop_tmp/fake-node"
    TMUX_BIN="$stop_tmp/fake-tmux"
    TEAM_AGENT_STATUS_HELPER="$tmp/unused-status-helper"
)

# Cooperative agent: /quit, then Ctrl+C / Ctrl+D, then verified stopped.
stop_output="$(env "${stop_env[@]}" "$root/bin/team-agent" stop stoppable-agent)"
[[ "$stop_output" == stoppable-agent\|stopped\|* ]]
grep -q "send-keys -t %501 /quit Enter" "$FAKE_STOP_TMUX_LOG"
grep -q "send-keys -t %501 C-c" "$FAKE_STOP_TMUX_LOG"
grep -q "send-keys -t %501 C-d" "$FAKE_STOP_TMUX_LOG"

# Second stop is a no-op and must not touch tmux again.
: >"$FAKE_STOP_TMUX_LOG"
again_output="$(env "${stop_env[@]}" "$root/bin/team-agent" stop stoppable-agent)"
[[ "$again_output" == stoppable-agent\|already-stopped\|* ]]
[[ ! -s "$FAKE_STOP_TMUX_LOG" ]]

# Already stopped: exit 0, no tmux traffic.
already_output="$(env "${stop_env[@]}" "$root/bin/team-agent" stop already-agent)"
[[ "$already_output" == already-agent\|already-stopped\|* ]]
[[ ! -s "$FAKE_STOP_TMUX_LOG" ]]

# Unknown state is refused with exit 3, and nothing is sent.
set +e
env "${stop_env[@]}" "$root/bin/team-agent" stop broken-agent >/dev/null 2>&1
stop_broken_rc=$?
env "${stop_env[@]}" "$root/bin/team-agent" stop stubborn-agent >/dev/null 2>&1
stop_stubborn_rc=$?
env "${stop_env[@]}" "$root/bin/team-agent" stop no-such-agent >/dev/null 2>&1
stop_missing_rc=$?
set -e
[[ $stop_broken_rc -eq 3 ]]
[[ $stop_stubborn_rc -eq 4 ]]
[[ $stop_missing_rc -eq 2 ]]
# No path may signal a process.
if grep -qiE 'kill|SIGTERM|SIGKILL' "$FAKE_STOP_TMUX_LOG"; then
    echo 'stop unexpectedly signalled a process' >&2
    exit 1
fi

echo 'team-agent offline tests: OK'
