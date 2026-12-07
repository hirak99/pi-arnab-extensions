# Team tooling recipe

Example, generic copy of a team-agent manager for the Pi agent harness: start,
stop, clone, delete and restore registered team agents that live in tmux
windows. It assumes the `agentic-team` extension is loaded, so every agent has
a team registration (name, duties, teams) that identifies its live process.

The `bin/` scripts `team-agent-status.mjs`, `team-agent-registration.mjs`,
`pi-session-lock` and `team_agent_lifecycle.py` are helpers used by
`team-agent`; you normally only call `team-agent` itself.

## team-agent

Inspect or start registered Pi team agents in tmux. Prerequisites: `tmux`,
`node` (>= 22, override `NODE_BIN`), `pi` on `PATH` (override `PI_BIN`), and
the agentic-team store (override `TEAM_AGENT_STORE_MODULE` if this recipe is
not inside the pi-arnab-extensions monorepo).

Config: `${XDG_CONFIG_HOME:-$HOME/.config}/team-agents/team-agents.conf`
(override `TEAM_AGENT_CONFIG`), one agent per line, mode 600:

```text
name|full-pi-session-id|absolute-working-directory|tmux-session-name
coder-1|00000000-0000-0000-0000-000000000001|/home/alice/agents/coder-1|agents
```

The 4th field is the tmux **session** name (e.g. `agents`); each agent gets
its own tmux **window** named after the agent. See
`examples/team-agents.conf.example`.

Subcommands (output is `name|state|reason` lines):

- `list` — status of every configured agent.
- `status <agent>` — inspect one agent; exit 1 if its state is `unknown`.
- `require-running <agent>` — exit 0 only if running; never launches.
- `start <agent>` — idempotent launch; verifies liveness before reporting `running`.
- `start-all` — start every configured agent; exit 1 if any failed.
- `stop <agent>` — graceful Pi exit only (`/quit`, then Ctrl+C/Ctrl+D); no signals, pane and jobs kept.
- `clone <source> <target> [--model p/id] [--thinking L] [--worktree] [--dir P] [--no-start] [--dry-run]` — new directory, fresh session on the source's live model, duties carried over; `--worktree` adds a plain `git worktree add` when the source is a git checkout.
- `delete <agent>` — reversible; agent must be stopped.
- `undelete <agent>` — exact inverse of `delete`.
- `purge <agent> [--yes] [--discard-work] [--no-salvage] [--salvage-limit-mb N] [--archive-sessions]` — permanent removal; dry run without `--yes`, unsaved work salvaged first.

Exit codes: 0 ok / 1 launch rejected by tmux or a `start-all` failure / 2
usage or config error / **3 state uncertain, nothing launched** / 4 launch not
verified in time.

## Start agents on system restart

1. Install tmux and make sure `node` (>= 22) and `pi` are on the user `PATH`.
2. Copy `boot/pi-team-agents.service.example` to
   `~/.config/systemd/user/pi-team-agents.service`; set the install
   path (`TEAM_TOOLING_DIR` and the `ExecStartPre` path, both `%h/team-tooling`
   by default) and replace `<AGENT NAMES>` in `ExecStart`.
3. `systemctl --user daemon-reload && systemctl --user enable pi-team-agents.service`.
4. `loginctl enable-linger $USER` — user services otherwise do not run at boot.
5. Write your config to `~/.config/team-agents/team-agents.conf`; put the same
   tmux session name (e.g. `agents`) in the 4th field for every boot agent.

These scripts are an example set: adapt paths, unit and workflows to your own
setup before relying on them.
