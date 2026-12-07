# pi-arnab-extensions

A local-first monorepo for Pi extensions managed by Arnab and the DevOps
Agent. Some packages are original projects; others are heavily modified forks.
Each package retains its own authorship, attribution, and license.

![The Team Console: agents, chat with a review card, and the board](packages/pi-team-console/docs/desktop.webp)

*The optional [Team Console](packages/pi-team-console): a web interface for a team of Pi agents. Invented agents and data.*

## Extensions

Loaded by default:

| Package | Directory | Origin and license |
| --- | --- | --- |
| Agentic Team | `packages/agentic-team` | Original project; Apache-2.0 |
| Watch | `packages/pi-watch` | Original project; Apache-2.0 |
| Background Jobs | `packages/pi-background-jobs` | Original project; Apache-2.0 |
| Compact At | `packages/pi-compact-at` | Original project; Apache-2.0 (does nothing until you set a limit) |

Optional, **off by default** (in this repository, not loaded by `pi install`):

| Package | Directory | Origin and license |
| --- | --- | --- |
| Team Console (recommended) | `packages/pi-team-console` | Original project; Apache-2.0 |
| Discord Remote | `packages/discord-remote` | Heavily modified fork of [Chuan Bai's `pi-discord-remote`](https://github.com/t2o2/pi-discord-remote); MIT |

Both let you watch and talk to your agents remotely. **Prefer the Team Console
if you can host it yourself:** it is richer (live state, running jobs, watchers,
subagents and tasks, reviews and a board, images, math) and secure (its own
login, a local socket between agents and hub, nothing sent to a third party).
Discord Remote is fully supported, but it is plain chat, and what Discord
stores and logs is outside your control.

To turn one on, add its entry file to `extensions` in `~/.pi/agent/settings.json`
(or try it once with `pi -e <path>`), then `/reload`:

```json
{
  "extensions": [
    "<repo>/packages/pi-team-console/src/bridge/index.ts",
    "<repo>/packages/discord-remote/extensions/index.ts"
  ]
}
```

Each needs its own configuration to do anything (`pi-team-console init`, and
the Discord config described in its README). With a `git:` install, `<repo>` is
the folder Pi cloned it to.

## Recipes

Short guides and example code for running a team of agents, in [`recipes/`](recipes/README.md):
getting started, recommended setup and conventions, subscription usage meters for the
Team Console, and `team-agent` (start, stop, clone agents; restore them after a reboot).

## Recommended companion plugins

These are separate projects, not part of this repository and not loaded by it.
They are listed because they cover work this repository deliberately leaves out.
Both are MIT-licensed. Install them with Pi:

```bash
pi install npm:@tintinweb/pi-subagents
pi install npm:@tintinweb/pi-tasks
```

| Plugin | Why use it alongside these extensions |
| --- | --- |
| [`@tintinweb/pi-subagents`](https://github.com/tintinweb/pi-subagents) (strongly encouraged) | The extensions here build a persistent team: long-lived, named agents that message each other through a durable inbox, keep their state across `/reload`, and can be watched from the Team Console or Discord. They do not provide ephemeral subagents. That is what this plugin is for: short-lived helpers an agent starts for one piece of work (parallel research, a review, a bulk change) and then discards. The two fit together: a team member delegates to subagents while the team stays stable. The Team Console shows an agent's running subagents, what each is doing and its tokens so far, and shows an agent that is waiting on them as working. |
| [`@tintinweb/pi-tasks`](https://github.com/tintinweb/pi-tasks) | A planning aid for each agent: structured tasks with dependencies and a live task list above the editor, so an agent can plan and track its own multi-step work. It is for an agent's own task list, not for talking to other agents; use Agentic Team for that. |

Neither plugin is required. Every extension in this repository loads and works
without them.

## Licensing

Apache-2.0 is the default license for original monorepo content. A package's
own `LICENSE` takes precedence. Discord Remote remains MIT. Agentic Team,
Watch, Background Jobs, Team Console, Durable Inbox, and Output Store are original projects and each keeps an identical
Apache-2.0 license copy for standalone package distribution.

The original repositories remain unchanged. This monorepo's own upstream is
`origin` (`https://github.com/hirak99/pi-arnab-extensions`).

## Git installation

Install the default extensions directly from the upstream repository:

```bash
pi install git:github.com/hirak99/pi-arnab-extensions@main
```

## Local installation

Load the default extensions:

```bash
pi install /home/arnab/git/pi-arnab-extensions
```

Select only Agentic Team in `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    {
      "source": "/home/arnab/git/pi-arnab-extensions",
      "extensions": ["packages/agentic-team/src/index.ts"]
    }
  ]
}
```

Resource filters can similarly select the Discord Remote `dist` entry. Review
and test changes before enabling extensions; extensions execute with Pi's OS
permissions.

## Development

```bash
npm install
npm run build
npm run check
```

Each package retains its own documentation, license, tests, and package
metadata. Use explicit Git author/committer identity for new commits.
