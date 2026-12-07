# Getting started

A first agent in five steps. It then becomes your coordinator and can set up the rest.

1. **Install** the extensions (Pi must already work):
   `pi install git:github.com/hirak99/pi-arnab-extensions@main`
   This loads Agentic Team, Watch, Background Jobs and Compact At. Optional companions
   (subagents, tasks) are in [`../setup`](../setup/README.md).
2. **Pick one root directory for all agents**, e.g. `~/agents/`. Nothing forces agents to live
   there (an agent can join from any directory), but one root keeps them easy to find, clone and back up.
3. **One kebab-case subdirectory per agent**: lowercase words joined by dashes, e.g.
   `~/agents/dev-agent-1`.
4. **Start Pi from there** and ask it to join a team:
   ```bash
   mkdir -p ~/agents/dev-agent-1 && cd ~/agents/dev-agent-1 && pi
   ```
   > Register yourself as "Dev Agent 1" in team "dev" (you coordinate the others).

   The agent calls `team_register`. From then on it is reachable by the other agents and
   survives restarts under the same identity.
5. **Let it take over.** Ask it to read this repository's README and `recipes/` (with a
   `git:` install, `<repo>` is the folder Pi cloned to) and offer next steps, typically:
   the web console (`packages/pi-team-console`), more agents (clone with
   [`team-tooling`](../team-tooling/README.md)), and the conventions in
   [`setup`](../setup/README.md).
