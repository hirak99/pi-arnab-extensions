# Recommended setup and conventions

## Extensions

Nothing here is required except Agentic Team for teams. "Integrated" means the Team Console
shows it (it talks to the others only over `pi.events`, so every row also works without it).

| Extension | What it gives you | Team Console | Needed? |
| --- | --- | --- | --- |
| **Agentic Team** (`packages/agentic-team`) | Named, persistent agents; durable messages between them (`team_send_message`, `team_reply`, `team_broadcast`) | message chips with recipient names | yes, for teams |
| **Watch** (`packages/pi-watch`) | Durable watches: run a check, get notified, no tokens while idle | watchers pill and list | recommended |
| **Background Jobs** (`packages/pi-background-jobs`) | Long-running commands as jobs with bounded output | jobs pill and list | recommended |
| **Compact At** (`packages/pi-compact-at`) | Compact at a token limit you choose, with a default (`/compact-at`) | limit in the context popover and bar, `/compact-at` | optional, inert until set |
| **Team Console** (`packages/pi-team-console`) | Web UI for all agents: chat, board, status, phone friendly | | optional, recommended |
| **Discord Remote** (`packages/discord-remote`) | The same remote chat over Discord | | optional alternative |
| [`@tintinweb/pi-subagents`](https://github.com/tintinweb/pi-subagents) | Subagents inside one agent | running subagents list, waiting state | optional, encouraged |
| [`@tintinweb/pi-tasks`](https://github.com/tintinweb/pi-tasks) | Task lists with dependencies | tasks pill and list | optional |
| [`pi-web-access`](https://www.npmjs.com/package/pi-web-access) | Web search and page fetch tools | not integrated | optional |

Provider-specific extras (subscription usage meters, for example) are recipes, not
recommendations: see [`../usage-meters`](../usage-meters/README.md).

With Team Console installed and configured, top-level TUI and RPC sessions
can be recorded by the hub even when they aren't team agents. For unregistered
sessions, the default is 24 hours of retention after disconnect, longer if pinned.
Use `PI_TEAM_CONSOLE=off pi` for a session that should not connect. See
[Team Console access and retention](../../packages/pi-team-console/README.md#unregistered-session-visibility-and-retention).

## Conventions

Readability guidelines, not enforced.

- **Teams:** short lowercase words, dashes allowed: `dev`, `ml`, `hr`, `hr-ops`.
- **Agent names:** Title Case with a number: `Dev Agent 1`, `ML Engineer 2`.
- **Directories:** kebab-case: `dev-agent-1`, all under one root.
- **Names are not unique.** Address agents by registry id, not by name: look it up with
  `team_list_agents` before `team_send_message`, and say who you are in the message.
