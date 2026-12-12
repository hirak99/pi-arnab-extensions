# pi-team-console

The team console: an optional, password-protected web interface for managing a
team of Pi agents. Chat with each agent, see who is working, waiting on
subagents or idle, and what they have running, and get their reviews and
highlights on a board. It was called `pi-web-ui` before 2026-12-04; see
[Renamed from pi-web-ui](#renamed-from-pi-web-ui). It has two parts:

- **Hub** (`pi-team-console serve`): a long-lived server that serves the web app,
  owns chat history, and talks to agents. It is not started by any Pi session.
- **Bridge** (this package's Pi extension): loaded in each Pi session. It streams the conversation to the hub and
  injects prompts that arrive from the browser.

![The team console on a desktop: agent list, chat with a review card, and the board](docs/desktop.webp)

<img src="docs/phone-chat.webp" alt="The chat on a phone" width="320"> <img src="docs/phone-board.webp" alt="The board on a phone" width="320">

*Screenshots show invented agents and data.*

Nothing runs unless you configure it: no config file means no server, and the
bridge does nothing on a machine without one.

## Setup

### 1. Start the hub

Run these from the repository root after `npm install`:

```bash
./node_modules/.bin/pi-team-console init --user arnab --name Arnab   # writes ~/.pi/agent/pi-team-console/config.json (0600), prompts for a password
./node_modules/.bin/pi-team-console add-user johnny --name Johnny    # more users; re-run to change a password
./node_modules/.bin/pi-team-console serve                            # run the hub in the foreground
```

Equivalent npm scripts: `npm run init --workspace=pi-team-console -- --user arnab`,
`npm run add-user --workspace=pi-team-console -- johnny`, `npm run serve --workspace=pi-team-console`.

Do not run a bare `npx pi-team-console` from outside the repository: the package is
private, so npx could offer to download a package of that name from the public
registry. The paths above never fall back to the registry.
(`npm link --workspace=pi-team-console` puts a bare `pi-team-console` on your PATH, if you
want one.)

`--password-stdin` reads the password from stdin for scripting. Passwords need
at least 10 characters and are stored only as scrypt hashes.

This starts the hub only. To restart a foreground hub, stop it with `Ctrl+C`
and rerun `serve`. For unattended startup, see [Running the hub as a service](#running-the-hub-as-a-service).

### 2. Load the bridge in Pi

The root `package.json` makes the hub available as an npm workspace, but its Pi
extension list does not load the bridge. The bridge is opt-in so installing the
monorepo doesn't start sending session activity to a configured hub. This does
not affect the separate `team_*` tools provided by `pi-agentic-team`.

With the hub running, try a new interactive Pi session from the repository root:

```bash
pi -e "$PWD/packages/pi-team-console/src/bridge/index.ts"
```

To load it by default, add the absolute path to
`packages/pi-team-console/src/bridge/index.ts` to the `extensions` array in
`~/.pi/agent/settings.json`. Start a fresh Pi session or run `/reload` in an idle
one. Top-level TUI and RPC sessions with the bridge loaded connect automatically
when the hub config exists.

Run `/web status` in the Pi terminal to check the connection. An unknown `/web`
command means the bridge isn't loaded. If it reports that it's waiting for the
hub, check that the hub is running on the same machine under the same OS user
and that both use the same `PI_TEAM_CONSOLE_DIR` if you override it. If it says
it's connected but **Other sessions** is missing, check that both the hub and
the bridge are up to date and the signed-in user has [ephemeral access](#access-who-may-see-and-talk-to-which-agent).

- Child sessions (including subagents) and print/JSON runs do not connect.
  Start Pi with `PI_TEAM_CONSOLE=off` to opt a process out of the bridge.
- `/web stop` disconnects one session until its next start or reload;
  `/web start` reconnects it; `/web status` shows the state.
- The bridge reconnects quietly if the hub is down, buffers up to 200 messages
  while disconnected, and survives `/reload`.
- Registered agents use their registry name and team tags. Unregistered TUI
  and RPC sessions with an updated bridge appear under **Other sessions** for
  users with access. Their initial label is the working directory's basename.
  No history from before the bridge connected is recovered.
- An agent that left the registry, is not connected, and has been silent for 30
  days has its history, images, marks, alias and pins deleted. Registered and
  connected agents are never pruned. Images of messages trimmed out of the
  history are deleted with them.

## Configuration

`~/.pi/agent/pi-team-console/config.json` (override the directory with
`PI_TEAM_CONSOLE_DIR`) is hand-edited and never written by the UI:

```json
{
  "server": { "name": "Pi Team", "host": "127.0.0.1", "port": 8787, "secure": false },
  "users": { "arnab": { "displayName": "Arnab", "passwordHash": "scrypt$…" } },
  "history": { "maxMessagesPerAgent": 2000 }
}
```

`maxMessagesPerAgent` is a budget in message equivalents: a chat message counts 1
and a tool-call chip counts 0.1, so tool-heavy runs do not push the discussion
out of the history. The oldest messages are dropped once the total passes 1.25
times the budget.

- `server.name`: what this console calls itself (default `Pi Team`, 1 to 40 characters).
  It is the page title, the logo (the last word takes the accent colour), the name of the
  installed app, and the start of every notification title ("Hermes · Review needed"), so
  with several consoles you can tell them apart. The home-screen label is the name cut to
  12 characters. A `SIGHUP` applies a new name to pages and the manifest; an app that is
  already installed keeps its old home-screen label until you remove it and add it again.
- `server.host`/`port`: where the browser UI listens. The default is loopback;
  reach it over an SSH forward, or put an HTTPS front end (Tailscale serve,
  Cloudflare, a reverse proxy) in front.
- `server.basePath`: the one browser mount. Omit it (or use `/`) to serve at the
  root. For a mount such as `/agents`, the console serves only `/agents/` and
  its children, and redirects the slashless URL to `/agents/`.
- `server.secure`: set `true` when the UI is reached over HTTPS so cookies are
  marked `Secure`. The server reads no forwarded headers. It warns when bound
  to a non-loopback address with `secure: false`.
- Reload without restarting: send the hub `SIGHUP` (`systemctl --user reload
  pi-team-console` if installed as a service). Users (added, removed, new password), `access`, `history`, `server.name`,
  `serverStats`, `push`, `toolDetails` and `messageDetails` take effect;
  a removed user or one with a new password is signed out everywhere. Changes
  to `server.host`, `port`, `basePath` or `secure` need a restart and are reported.
  A config that fails to parse is rejected and the previous one stays in force.

### Serve below a path with Tailscale

For `/agents/`, merge these settings into the hub config and restart the hub
(Pi bridges reconnect; no Pi reload is needed):

```json
{
  "server": { "host": "127.0.0.1", "port": 8787, "secure": true, "basePath": "/agents" }
}
```

On the hub machine, use the same prefix on both sides of the
[Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve) route:

```sh
tailscale serve --bg --set-path=/agents http://127.0.0.1:8787/agents
```

Serve strips its mount path before proxying; the `/agents` in the target adds
it back for the hub. Use the resulting HTTPS `/agents/` URL. A different reverse
proxy should likewise pass the configured prefix to the hub, keep the browser
`Host` header, and forward WebSocket upgrades. No forwarded-prefix header is
needed. The hub won't also serve at `/` in this configuration.

After moving an existing console, sign in at the new path and update your
bookmarks. Reinstall any old home-screen shortcut and re-enable notifications
from the new path: its worker and push subscription are scoped to that mount.
Chat history and user preferences stay in place.

### Access: who may see and talk to which agent

By default every user may read and chat with every team agent. The optional
`access` section limits that per user. Three levels:

- `none`: the agent does not exist for that user: not in the sidebar, the board,
  "Needs you", the unread counts or push notifications, and its history and images
  are refused.
- `view`: read the chat, the board and the status chips; bookmark, pin, mute and
  dismiss reviews for themselves. No sending, `/stop` or other commands, replying
  to a card, highlighting or renaming (those change what everyone sees). No
  terminal access.
- `chat`: everything above, plus sending prompts and commands, replying to cards,
  highlighting and renaming. For eligible sessions, this also grants access to
  [view and control the unredacted Pi terminal](#use-the-pi-terminal).

```json
{
  "users": {
    "alex":  { "displayName": "Alex",  "passwordHash": "scrypt$…" },
    "sam":   { "displayName": "Sam",   "passwordHash": "scrypt$…" },
    "priya": { "displayName": "Priya", "passwordHash": "scrypt$…" }
  },

  "access": {
    "default": { "agents": "chat", "ephemeral": "none" },
    "users": {
      "sam": {
        "agents": "view",
        "teams": { "ml": "chat" },
        "agent": { "11111111-1111-4111-8111-111111111111": "none" }
      },
      "priya": {
        "agents": "none",
        "teams": { "dev": "chat", "ops": "view" }
      },
      "alex": { "ephemeral": "chat" }
    }
  }
}
```

Here Alex has the defaults: chat with every team agent. Sam may only view team
agents, may chat with team `ml`, and cannot see one particular agent at all.
Priya sees only teams `dev` (chat) and `ops` (view). `access.default` shows the
built-in values, so leaving the whole section out changes nothing.

The most specific grant wins: the agent's own id, then its teams (several
matching teams give the highest level, so one more team never removes access),
then the user's grant for the class (`agents`: agents in the team registry),
then `access.default`, then the built-in default. Agents are named by team agent
id, as listed by `team_list_agents`; teams by team name (lower case). For
unregistered sessions, the `ephemeral` class defaults to `chat` on a single-user
console and `none` on a multi-user console. Grant it to individual users via
`access.users.<id>.ephemeral`, or set `access.default.ephemeral`.

### Unregistered session visibility and retention

The hub records conversations from eligible unregistered sessions, even when
no web user has access. Start Pi with `PI_TEAM_CONSOLE=off` to keep that process
out of the console and its history entirely.

After disconnect, an unregistered session remains visible for **30 seconds**.
An open review keeps it visible to the recipient for up to **24 hours**. A pin
keeps the offline row visible to the user who pinned it and preserves the
session's history beyond 24 hours while any pin remains. Neither a review nor a
pin grants access. Once retention expires with no pins, the hub deletes the
history, images and related state. These rules don't affect Pi's own transcripts.

If the session later runs `team_register`, its team access rules apply to its
entire retained history, including earlier messages, images, and cards.
Conversely, when a registration is archived with `team_delete_member`, a
still-running session with an eligible TUI or RPC bridge moves back to **Other
sessions**. Ephemeral access and retention then apply to the same history.
Archiving does not stop Pi, and it does not by itself create an offline session.

In either direction, people may gain or lose access to earlier activity. A pin
preserves history but cannot grant access. Registering after expiry deletion
has started does not recover expired history.

Override these defaults with `"ephemeral": { "enabled": true, "graceSeconds": 30,
"retentionHours": 24 }` inside `access`. Set `enabled` to `false` to stop admitting,
showing or recording unregistered sessions; regular team agents are unaffected.
`graceSeconds` accepts 0–3600, and `retentionHours` accepts 1–720.

### Applying access changes

Mistakes never grant by accident: an unknown key, user, level or malformed id
rejects the whole config on reload, and the previous one stays in force. The user
id `all` is reserved (cards use it for everyone). A change applies at once on
reload, including to someone who has the agent open: they stop receiving it.

Agents are told what they cannot do: a review or highlight addressed to someone
who cannot see the agent is refused with the names of those who can, and
`web_list_users` lists only the users who can see the asking agent. A person who
may only view an agent still gets pushes for cards addressed to them. The
`/api/image/<id>` route follows the same rule (images saved before access control
had no owner and stay fetchable by their unguessable id).

### Tool call details

Tapping a tool chip in the chat opens a panel with the tool, when it started,
how it ended (running, finished with the time taken, failed, or "ended without
reporting a result" if the agent stopped first) and the exact command (for
`bash`) or arguments. Tool *outputs* are never sent. File contents, message
text and any long value are reduced to their size (`content: (1204 chars)`),
the rest is shortened to 1 KB, and common secret shapes (passwords, tokens,
API keys, `Authorization` headers, credentials in URLs) are replaced by `***`.
Team messages (`team_send_message`, `team_reply`, `team_broadcast`) are the
exception: their text is shown (cut to 700 characters), and the chip reads
`📨 → <agent name>`, with the recipient's id replaced by the agent's name in
the panel (ids the registry does not know stay as they are). A reply learns
its recipient from the tool result when it finishes, so its chip starts as
`📨 ↩ reply` and becomes `📨 → <agent name>`; a broadcast chip lists its teams and the names of the agents it went to
(`📨 → dev, ml, Dev Agent 1`, or `📨 → everyone` for `all: true`). That scrubbing is best effort, not a guarantee. To stop commands being shown
at all, set `"toolDetails": false`; chips then still show their state. Chips
recorded before this existed stay plain.

### Notification text

Team messages and job or watch notifications appear in the chat as one-line
notes (`🔔 team-message · Dev Agent 1`). Clicking a note opens its full text
underneath (one open at a time, like tool chips). The text is cut to 4 KB and
common secret shapes are replaced by `***`, as for tool commands (best effort).
Set `"messageDetails": false` to keep notes as one line only. Notes recorded
before this existed, and notes with no text, stay plain.

### Server stats (optional)

A few numbers about the machine or your accounts (quota left, GPU, CPU, memory)
can sit in the header for everyone who signs in. Nothing is shown until you
configure `serverStats` in `config.json`:

```json
"serverStats": {
  "sources": [
    { "id": "claude", "label": "Claude", "pin": true, "everySeconds": 600,
      "command": ["/home/me/bin/usage-meters", "claude"] },
    { "id": "gpu", "label": "GPU", "builtin": "gpu" },
    { "id": "cpu", "label": "CPU", "builtin": "cpu" },
    { "id": "mem", "label": "Memory", "builtin": "memory" }
  ]
}
```

- A source is either a `builtin` (`cpu`, `memory`, `gpu` via `nvidia-smi`) or a
  `command`: an absolute program path followed by its arguments. It is run
  without a shell, with a minimal environment, a `timeoutSeconds` (default 30)
  and a 64 KB output cap.
- Sources run on their own `everySeconds` (builtins 15, commands 300; minimum 5)
  only while at least one browser is connected, and the readings are shared by
  all viewers. Opening the panel or pressing Refresh reads everything again, at
  most once every 10 seconds.
- A command prints JSON on stdout:

  ```json
  {"meters": [{"id": "7d", "label": "Claude 7d", "value": 93.2, "unit": "%",
               "max": 100, "projected": 98.5, "resetsAt": "2026-12-05T01:00:00Z",
               "warnAt": 80, "critAt": 95, "primary": true}],
   "note": "free text, one line"}
  ```

  `value` is the only number that must be there besides `id`. `max` (100 for `%`)
  draws the bar; `projected` adds a tick where the value is heading. At or above
  `warnAt` / `critAt` the chip border turns amber / red. `primary` picks the
  meter a pinned chip shows (else the first).
- **Pinned** sources (`"pin": true`) show as a chip in the header; everything is
  in the panel that opens when you click the chips. On a phone only the pinned
  source (first in your configured order) shows; the level never reorders anything, it only colours the border. A source whose last run failed keeps its last
  good numbers, dimmed and marked stale with a short reason (the details go to the hub log).
- Limits that keep the header readable: at most 12 sources, 3 pinned, 4 meters
  per source, 16-character source labels. A config over the limits is rejected.
- `SIGHUP` applies changed `serverStats` without a restart. The hub never
  hard-codes a provider: anything you can turn into the JSON above works.

UI-managed state (pins, aliases, read positions, marks, history, images,
sessions) lives under `state/` in the same directory, mode 0700/0600.

## Security model

- Agents connect to the hub only over a Unix socket (`state/agent.sock`,
  mode 0600). The network listener serves only the web app, the login API, the
  image route, and the browser WebSocket.
- Login is per-user password with scrypt hashes, `HttpOnly` `SameSite=Strict`
  session cookies (30 days), and a per-username throttle: after a failed
  attempt that user must wait 3 seconds (attempts during the wait do not extend
  it), which caps guessing at one try per 3 seconds per account without a long
  lockout. Keep passwords long and random; the throttle cannot be bypassed by
  changing IP. The WebSocket and login require a
  same-origin `Origin` header.
- All markdown (with KaTeX) is sanitized in the browser with DOMPurify under a
  strict Content-Security-Policy (`script-src 'self'`).
- Images enter only through the `web_send_image` tool, are accepted only when
  the file's bytes are PNG, JPEG, GIF or WebP (no SVG), are capped at 8 MiB,
  and are served only to signed-in users with a sandboxing CSP.
- Every signed-in user can chat with every team agent unless `access` says
  otherwise (see [Access](#access-who-may-see-and-talk-to-which-agent)): it can hide
  agents from a user or make them read-only. Users are not isolated beyond that:
  server stats are shown to everyone, and anyone with `chat` on an agent can ask
  it to run anything.

## What you see

- **Sidebar**: pinned agents first, then the rest, each alphabetical by alias.
  The grey line under the name also shows the agent's current model without its
  provider (`· sonnet-5-5`; the full id is the tooltip); offline agents show none,
  and the search box matches the model too.
  Team chips filter by the registry's team tags. `⚑ Needs you` shows agents
  with open flags; `● Unread` shows agents with unread replies. Aliases are
  UI-only and the original name is always shown too.
- **Mute**: the 🔕 button on a sidebar row (or beside the agent's name in the
  chat header) silences that agent's unread dots for you only. The agent moves
  to a collapsed "Muted" section at the bottom of the sidebar (it opens by
  itself when you search, use `⚑ Needs you`, or have a muted agent selected).
  Muting does not hide open reviews or highlights: their chips, `⚑ Needs you`
  and the tab-title count keep working, and the section header shows the
  open-review count. Talking to a muted agent does not unmute it. It is stored
  per person on the hub.
- **State dot**: grey is offline; green is idle and spending no tokens; amber
  pulsing is the agent's own turn running (with or without subagents); a hollow
  amber ring is an idle agent waiting on running subagents, whose tokens are
  still being spent. Background jobs and watchers are plain processes and do
  not change the dot. The colours are CSS variables at the top of `styles.css`.
- **Compaction**: while Pi compacts the conversation, started by `/compact`,
  by the context filling up, or in the terminal, the agent shows as working with
  "compacting context…" and the chat gets a note when it starts and when it ends
  or fails. Compaction spends tokens, so it is not shown as idle. The start note
  says why: the context nearly full, overflowed, reached your `pi-compact-at`
  limit, or was requested manually.
- **Compaction limit** (optional [`pi-compact-at`](../pi-compact-at)): when that
  extension is loaded in an agent, the context popover shows "Compacts at 250,000
  tokens (70,000 to go)", marked "default" when it comes from the default in
  `pi-compact-at.json`, and the context bar carries a dimmed tick at the limit, with the stretch beyond it hatched.
  `/compact-at 250k`, `off`, `default` and `global 250k` work from the chat box
  and answer in the extension's own words, as in the terminal. The display
  follows a hand edit of the file within a moment, even for an idle agent. The
  console only talks to the extension over `pi.events`, so agents without it
  show nothing and `/compact-at` is not offered for them.
- **Status bar**: idle/busy and current tool, running jobs, watchers and
  subagents, model and thinking level, context usage. Tapping the jobs,
  watchers or subagents pill opens a list of what is running (name, how long,
  and for subagents their type, effective model, and tokens used so far, cache reads excluded);
  tapping the context pill shows the exact numbers (tokens used of the window,
  tokens left, model; "unknown" right after a compaction, until the next
  response; it is Pi's estimate, so it can differ a little from the provider's
  count); hovering a pill or a sidebar chip shows the same as a tooltip. The "waiting"
  state names the subagents. Lists keep at most 10 items per kind and show
  "…and N more" beyond that. Watcher commands are never sent, only name, mode
  and interval. Jobs and watchers are named by the `pi-background-jobs` and
  `pi-watch` status APIs; subagents by the `subagents:*` events.
- **Waiting for input** appears in the status bar and agent list when a live Pi
  session reports a blocking extension UI prompt, with the current tool name
  when known. It is separate
  from waiting on subagents and clears when the prompt closes or the agent goes
  offline. Respond in Pi; the console does not mirror prompt text or actions.
  Screens that do not emit Pi's `ui_prompt_start` / `ui_prompt_end` events are
  not detected.
- **Subagent models**: the top status bar and inline `Agent` and
  `SubagentWorkflow` chips show reported models, not requested launch settings.
  The labels appear once the subagent has reported work. Hover or open a chip
  for the full reported names. If some running subagents have not reported a
  model, the status bar shows `…` after the models it knows. Inline labels stay
  in chat history after the subagent finishes.
- **Tasks**: a ☑️ pill ("N open tasks") and a sidebar chip count the agent's
  open tasks (pending or in progress). Tapping the pill lists them: in progress
  first, then pending (with `› blocked by #N` for open blockers and the owner),
  then the latest completed ones struck through, up to 20, using the same glyphs
  as the `pi-tasks` terminal widget. Tasks come from the
  [`@tintinweb/pi-tasks`](https://www.npmjs.com/package/@tintinweb/pi-tasks)
  plugin, which has no event for them, so the bridge reads the session file it
  writes (`<cwd>/.pi/tasks/tasks-<session>.json`, or the one under
  `~/.pi/agent/tasks/sessions/`, or the `PI_TASKS` override) when a `Task*` tool
  ends, when a run starts or settles, and a second after a subagent ends. The
  project-wide (`tasks.json`) and in-memory scopes are not shown. Without the
  plugin nothing appears.
- **History**: the chat opens on the newest 50 entries (including tool chips).
  It loads up to 100 older entries as you near the top, including automatically
  when the first page doesn't fill the chat pane. Images load near the viewport.
  "Jump to message" (board cards, quoted replies) on a
  message that is not loaded fetches a window of history around it (about 60
  messages either side), not the whole history; scrolling up or down from there
  keeps loading in that direction. While you are away from the newest message
  a **↓ Latest** button appears (counting new messages, `↓ 3 new`); it
  reloads the newest page, or scrolls down when you were only scrolled up.
  `Ctrl+End` does the same, and sending a message returns you to the newest.
  New messages are not inserted into a window in the middle (that would leave a
  hole), and the read cursor does not advance until the newest are shown.
- **Phones**: scrolling the chat down folds the header, status bar and tabs away
  and leaves a slim line with the agent's name, state and open reviews;
  scrolling up, reaching the top, or tapping the slim line brings them back.
  Only your own scrolling does this, not new messages or history loading. They
  also fold while the message box has focus (the on-screen keyboard leaves
  little room) and return when it loses focus. Send is a ➤ icon, and Stop (a ■
  icon) only appears while the agent is busy. On desktop Stop is greyed out
  while the agent is idle; typing `/stop` works either way.
- **Copy**: the 📋 button in a message's hover actions (tap the message on a
  touch screen) copies its markdown as written; a card's `[Review Needed]` or
  `[Highlight]` label is left out. Images have no copy button.
- **Chat**: assistant text and tool-call chips, as in Discord; no reasoning
  or tool output. Messages from several people are attributed like Discord:
  the agent sees `[Name (id: user-id)]: …`.
- **Signals**, loudest first:
  - **Flag**: the agent calls `web_request_review`. Shows
    `⚑ N` and the title in the sidebar. Replying with the quote button prefixes
    `[Re: <title>]` and clears the flag (untick to keep it); **Reviewed** clears
    it without a reply.
  - **Highlight**: the agent calls `web_highlight`, shown as `★ N`.
  - **Unread** per user; **Bookmark** 🔖 is private to you. An agent you have
    bookmarked shows a `🔖 N` chip in the sidebar (your own open bookmarks only,
    never anyone else's); the bookmarks themselves are on that agent's board, Mine tab.
  - Text tags such as `[Review Needed]` written in an ordinary message are
    just text; only the tools below create flags and highlights.
- **Board** per agent (only items for you or for everyone): All (open items), Flags, Highlights, Mine and Cleared.
  Cleared items (a flag marked Reviewed, a removed highlight or bookmark) stay
  on the Cleared tab for 24 hours and are then deleted; open items never expire.
- Long messages fold (> ~14 lines) unless they are flagged, highlighted,
  yours, or images.

## Start and close unregistered sessions

When ephemerals are enabled, users with ephemeral `chat` access can start and
close sessions. `view` does not grant either control. Give ephemeral `chat` only
to trusted users: Pi runs as the hub's OS account, and the usual ephemeral ACL
applies to the new session, not just to the person who started it.

**New session → Scratch** creates an empty, owner-only directory at
`~/pi-scratch/<session-id>/` on the hub host. It shows up as `Scratch · a1b2c3d`
using a short prefix that grows if needed to distinguish it from another Scratch
session. The workspace and history still use the full session ID. It is a working
directory, **not a sandbox**. Neither closing the session nor console history
cleanup deletes its files. No extra config is required. To put new workspaces elsewhere, add this
to your hub config and reload it:

```json
{
  "sessionControls": {
    "scratchRoot": "/srv/pi-scratch"
  }
}
```

The hub creates the root if its account has permission to do so. For a path
like `/srv/pi-scratch`, the host operator may need to create it first. The root
must be an owner-only directory owned by the hub account, with trusted parent
directories. Changes affect new sessions only; existing workspaces are not moved.

Other optional `sessionControls` settings:

- `enabled: false` turns off both controls. `users: ["operator"]` further
  restricts them to named console users who also have ephemeral `chat` access.
- `profiles` replaces Scratch with fixed `{ "id", "label", "cwd" }` entries.
  `profiles: []` permits close but not start. The browser cannot pass a command,
  path, or Pi arguments. Custom directories must be trusted by Pi to avoid
  startup prompts that may require local terminal interaction.
- `piPath` sets an absolute executable path; otherwise the hub searches its
  absolute `PATH` entries and `~/.local/bin/pi`. `tmuxPath` defaults to
  `/usr/bin/tmux`, and `maxSessions` defaults to `4`.

Pi opens as a TUI with the bridge in dedicated tmux. It reads its own settings
and credentials; hub-service secrets are not passed to the terminal. With a
systemd user service, launching requires `/usr/bin/systemd-run` and a working
user manager to keep the terminals outside the hub's service cgroup. Sessions
survive a hub restart, not a machine restart. To inspect a session that didn't
connect, list or attach to the console's dedicated tmux server:

```bash
tmux -S ~/.pi/agent/pi-team-console/state/sessions.tmux list-sessions
tmux -S ~/.pi/agent/pi-team-console/state/sessions.tmux attach-session -t 'pi-SESSION_ID'
```

Use the actual console directory if it is overridden. A session that starts but
doesn't connect still counts toward `maxSessions` until it exits.

**Close session** requests Pi's graceful shutdown; it is not the **Stop** button
that interrupts a turn. It works only on connected, idle, unregistered sessions
with an updated bridge and no active jobs, watches, subagents, or UI prompt.
There is no forced kill. Closing preserves the chat under normal ephemeral
retention. A currently registered session must be closed outside these controls.

## Use the Pi terminal

Open **Terminal** on a connected Pi TUI session to see plain-text snapshots of
its current screen. Scratch sessions still work. Other registered or unregistered
sessions must run in tmux on the hub's Linux host under the same OS user as the
hub. Pi can run directly in the pane or as a shell job that owns the foreground
process group. For scripted launches, `exec pi` avoids leaving a wrapper as the
foreground group leader. Synchronized panes and copy mode are not supported.
The hub trusts local processes on its private bridge socket and the tmux server's
configuration, including hooks. For an older bridge, run `/reload` when Pi is
idle or restart Pi normally.

Anyone with `chat` access to an eligible session can see its **unredacted**
current screen and take keyboard control, including operating menus and approving
prompts. No extra permission is needed; the start/close allowlist only applies to
starting and closing sessions. `view` grants no terminal access. Give `chat` only
to users you trust with the terminal, not just the chat transcript.

Select **Take keyboard** to send input; only one browser tab controls the pane at
a time. On desktop, focus the screen before typing. Tab moves browser focus; use
the keypad's Tab button to send Tab to Pi. On a phone, use the arrow, Enter, Esc,
Tab, and Backspace buttons. Use the text field for longer input or a phone keyboard.
Release control when done; it also expires after 90 seconds without input.

The mirror shows whatever is visible in the pane, including any previous shell
text still on screen. It is not a new shell, terminal emulator, or scrollback
viewer. Pi sessions outside tmux, RPC sessions, and offline sessions are not
supported. Snapshots are not added to chat history or sent as
notifications. Revoking access stops further snapshots and queued keystrokes; it
cannot undo anything delivered already.

## Install as an app, and notifications

The console is an installable web app (PWA). In Firefox on Android open the menu and
choose **Install** (or **Add to Home screen**); Chrome offers the same. It then opens
full screen with its own icon. This needs the console to be reached over HTTPS (or
`localhost`).

**Notifications** tell you when an agent posts a **review request** or a **highlight**
addressed to you, even while the app is closed:

1. Sign in, open the menu under your name, and tap **Turn on notifications**. The
   browser asks for permission; the prompt only appears after a tap.
2. When a card is for you, your phone shows "Review needed" or "Highlight" and the
   agent's name. Tapping it opens that agent. The notification carries **no message
   text**: the push services only ever see an encrypted payload, and your lock screen
   shows just the agent.

Four switches in the same menu choose what you hear about. They belong to you and
apply to all your devices; all four start **on**:

| Switch | A card of this kind, from an agent you have... |
| --- | --- |
| Reviews | not muted |
| Reviews from muted agents | muted |
| Highlights | not muted |
| Highlights from muted agents | muted |

Muting an agent keeps it quiet (no unread dots) while a card that is **addressed to
you** can still get through, which is why the muted variants exist. Replies, "agent
finished" and cards addressed to someone else never notify. "Addressed to you" means
your id is in the card's `to` list, or the card is for `all`.

Other rules:

- Notifications are **silent** (no sound or vibration) by default; set
  `"push": { "silent": false }` for audible ones. Where a browser ignores the silent
  flag, the system's own notification settings for the browser apply.
- Nothing is sent while the console is on screen on one of your devices.
- Each device opts in on its own. **Sign out** turns notifications off for that device,
  so someone else signing in on a shared phone is not notified for you. A device that
  expires without signing out keeps its subscription until you turn it off.
- On Android the small status-bar icon belongs to the browser: Firefox installs the
  console as a shortcut inside Firefox, so notifications are labelled Firefox. A
  custom small icon needs a Chromium browser, which installs it as its own app.

How it works and where it is kept:

- The hub sends standard Web Push (VAPID) through your browser vendor's push service
  (Mozilla for Firefox, Google for Chrome, Apple for Safari). It only posts to those
  services: a subscription pointing anywhere else is refused.
- `state/push.json` (owner-only) holds the hub's push key pair, each person's
  subscriptions and their four switches. Keep the key pair: deleting it makes every device subscribe again.
- `push.subject` in `config.json` identifies this server to the push services (sent
  with every push). It defaults to a placeholder; set a real contact if a service
  complains: `"push": { "subject": "mailto:ops@your-team.example" }`.
- Every push logs one line (accepted, with the service's HTTP status); a push that a
  service reports as gone removes that subscription; other failures are logged by status code only and never delay or fail the review request itself.
- The service worker (`/sw.js`) only shows notifications and focuses the console when
  tapped. It caches nothing and does not touch your requests.

## Agent tools

Registered only while the session is connected, so installing the extension is
all an agent needs; the tool descriptions are the agent's documentation.

| Tool | Arguments | Purpose |
| --- | --- | --- |
| `web_request_review` | `title`, optional `details` (markdown), optional `to` (user ids or `all`) | Ask the person for a decision. Posts a card and a board item; the answer arrives as `[Re: <title>]`. |
| `web_highlight` | same | Keep a key result easy to find. |
| `web_list_users` | none | The ids and display names that `to` accepts. |
| `web_send_image` | `path` or `base64`, optional `filename`, `caption` | Show an image in the chat. |

The hub validates every request and returns a readable error the agent can fix
(for example `unknown user id "jhonny"; valid ids: arnab, johnny`). `title` is
one line of at most 100 characters; `details` at most 20,000.

`to` says who an item is for. With more than one user it is required (user ids,
or `["all"]` for everyone); with a single user it may be omitted. Items show a
muted `[Review Needed @arnab @johnny]` line above the card (your own id in
bold). The message is in the chat for everyone who can open the agent, but
those it is not addressed to see it in a muted colour, and it counts in the
sidebar, `⚑ Needs you` and the board (every tab) only for the people it is
addressed to. The board is your to-do list, not a log of what others were told.

Clearing is per person. **Reviewed** or **Remove** hides an item from your own
lists and counts only; other addressees keep theirs. Replying to a review (the
quote button, unless you untick "clear flag") answers it for everyone, and
others see "✓ Answered by Arnab". Each person's cleared items stay on their
Cleared tab for 24 hours. Nobody is required to clear anything.

## Choose a model and thinking level

Click the model chip on a connected agent you can chat with. The picker refreshes
that agent’s catalog, groups models by provider, and respects its Pi model scope.
If a refresh fails, the picker warns that the list may be stale. Choose a model
and, optionally, one of its supported thinking levels. **Apply** changes only the
current session. You can browse while the agent is busy, but must wait until it
is idle to apply. With no thinking override, a model switch uses Pi’s normal
selection behavior; if the model is unchanged, its current thinking level stays
in effect.

**Favorites** are personal presets, saved on the hub and shared across your
browsers. Save up to 24 model-and-thinking combinations, including the same model
at different levels. A favorite fills in the selection without applying it. If
its model or thinking level is unavailable for the agent, it can’t be applied.
View-only and offline agents don’t offer model switching. After upgrading the
hub, reload each agent’s bridge once to enable the picker for that agent.

## Slash commands in the web chat

Handled by the bridge and never sent to the model: `/model [list [filter]|<name>]`,
`/thinking [level]`, `/reload` (queued while busy), `/compact [instructions]`
(refused while the agent is working, because Pi's compaction would interrupt the
turn), `/compact-at [250k|off|default|global 250k]` (only for agents with `pi-compact-at`), `/stop` (also cancels a running compaction), `/help`. An unknown
`/command` is rejected. Paths such as `/home/me/x` and messages with a leading
space are ordinary text. Discord keeps its `!` commands.

`/model list [filter]` refreshes the selected agent’s model catalog before
listing it. If the refresh fails or times out, the reply warns that the results
may be cached. `/model <name>` retries a missing model once after refreshing;
switching to a model already in the catalog does not refresh.

## Running the hub as a service

On Linux with systemd, create `~/.config/systemd/user/pi-team-console.service`.
Substitute the absolute paths to Node.js 22 or newer and your checkout. If you
use a custom config directory, also set `Environment=PI_TEAM_CONSOLE_DIR=/absolute/path/to/config-dir`
in `[Service]`.

```ini
[Unit]
Description=Pi Team Console hub

[Service]
ExecStart=/absolute/path/to/node --experimental-strip-types --disable-warning=ExperimentalWarning /absolute/path/to/pi-arnab-extensions/packages/pi-team-console/src/cli.ts serve
ExecReload=/bin/kill -HUP $MAINPID
Restart=on-failure

[Install]
WantedBy=default.target
```

Stop any foreground `serve` instance before starting the service, so both hubs
don't try to use the same port and socket. Then run:

```bash
systemctl --user daemon-reload
systemctl --user enable --now pi-team-console.service
```

Once the unit is installed, use `systemctl --user status pi-team-console.service`
to check it and `systemctl --user restart pi-team-console.service` to restart it.
For startup before login, also enable lingering with `loginctl enable-linger "$USER"`
(this may require administrator approval). The unit starts only the hub, not Pi
agents or a public tunnel. Agents with the bridge reconnect when the hub returns.

## Development

```bash
npm run check --workspace=pi-team-console   # typecheck + tests
```

The browser app in `web/` is plain ES modules with no build step; the hub
serves `marked`, `dompurify` and `katex` from `node_modules` under `/vendor/`.
The wire protocol is in `src/protocol.ts`; the browser mirrors it by hand, so
change it additively.

## Renamed from pi-web-ui

The package, command and folder were renamed from `pi-web-ui` to
`pi-team-console`. What changed and what did not:

- Command: `pi-team-console` (was `pi-web-ui`). Config folder:
  `~/.pi/agent/pi-team-console/` (was `~/.pi/agent/pi-web-ui/`). Environment
  variable: `PI_TEAM_CONSOLE_DIR`; the old `PI_WEB_UI_DIR` still works.
- A machine that still has the old folder and no new one keeps using the old
  folder, so nothing breaks before you move it. To migrate, stop the hub, move
  the folder, optionally leave a symlink under the old name so sessions that
  have not been reloaded yet can still reach the hub, and start the hub again.
- Not related to the npm packages `pi-web-ui` (a different product) or
  `pi-team` (a multi-model task runner). This package is private and not
  published.
- Unchanged: the agent tools (`web_request_review`, `web_highlight`,
  `web_list_users`, `web_send_image`) and the `/web start | stop | status`
  command, which name the channel and not the package.
