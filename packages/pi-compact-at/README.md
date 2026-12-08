# pi-compact-at

Compact a Pi session at a token limit **you** choose, whatever the model's
context window. For example, compact at 250k on a 1M-token model, so long
sessions stay cheap and focused. Pi's own threshold (window minus
`compaction.reserveTokens`) stays on as the safety net.

It registers no tools and adds nothing to the system prompt or the messages the
model sees, so loading it costs no context. It does nothing until you set a limit.

Works with the [Team Console](../pi-team-console): the console knows about this
extension. Its context popover shows "compacts at N", `/compact-at` works in
its chat box, and its compaction notes say the limit was the reason. Without the
console, the TUI works on its own.

![The Team Console's context popover: "Compacts at 250,000 tokens (default, 70,000 tokens to go)"](docs/compact-at-popover.webp)

*The Team Console's context popover. The dim tick on the context bar marks the limit; the hatched stretch beyond it is where the agent compacts first.*

## Use

```
/compact-at 250k      compact when a run ends with the context at 250k or more
/compact-at           show the limit and the current context size
/compact-at off       no limit for this session (even if a default exists)
/compact-at default   forget this session's choice and follow the default
/compact-at global 250k   set the default for sessions without their own
/compact-at global off    remove the default
/compact-at global        show the default
```

`250k`, `1.5m` and plain numbers are accepted; the minimum is 50k, because a
compaction keeps a summary plus the recent tail and a smaller limit would
compact every run.

## The default limit

So that forgetting to set a limit does not mean overshooting, a **default** can
apply to every session that has no choice of its own. It lives in
`~/.pi/agent/pi-compact-at.json` (or `$PI_COMPACT_AT_CONFIG`), outside Pi's own settings:

```json
{ "defaultLimit": 250000 }
```

`250k` as text is accepted too. Set it with `/compact-at global 250k` or by
editing the file; there is no restart or `/reload`. Every running session
watches the file, so an edit is noticed within a moment, even by an idle
session, and shown in the console at once. It is acted on at each session's
next run end (nothing compacts because a file changed). A model whose window is smaller than the default is unaffected
(Pi's own threshold fires first). A session's own limit, or its `off`, beats the
default; `/compact-at default` goes back to following it.

A bad edit (invalid JSON, a limit under 50k) keeps the last good default and is
reported once per problem. `/compact-at global` never overwrites a file it cannot
parse.

## How it behaves

- **When:** only after a run has fully settled (`agent_settled`), never in the
  middle of one. Compacting aborts a running turn, so a long autonomous run can
  go past the limit before it is checked; this is a soft target, not a hard cap.
- **Skipped:** when you aborted the run (Escape), when messages are queued (another
  run follows and checks again), and while Pi reports the size as unknown (right
  after a compaction, until the next response).
- **Per session:** a session's own choice (a limit, `off`, or `default`) is saved in
  the session (a custom entry), so it survives `/reload` and resuming. A new
  session follows the default; a fork keeps its parent's choice.
- **Setting it while idle:** if the context is already over the new limit, it
  compacts straight away.
- **Announced:** one notice, "Compacting: context reached your 250k limit (262k)…".
- **Give up:** if two limit-triggered compactions in a row still leave the session
  over the limit, it warns once and stops until the limit changes or the context
  drops below it.

## Events for other extensions

All on `pi.events`; no import needed.

- `pi-compact-at:request:v1` with `schema_version: "pi-compact-at.extension-request.v1"`,
  a `request_id`, and `operation`: `status`, or `set` with `text` (anything the
  command accepts: `250k`, `off`, `default`, `global 250k`) or `limit` (tokens, or
  `null` for off). Answered on `pi-compact-at:response:v1` with `ok`, a `message`
  for a person, and `result: { limit, source, min }` (`source`: `session`,
  `default` or `none`), or `ok: false` and `error`. It answers once the session's
  saved choice is known (after `session_start`); before that there is no answer,
  so ask again.
- `pi-compact-at:changed:v1` with `{ limit, source }`, whenever the limit in force
  changes (including by an edit of the file, noticed within a moment).
- `pi-compact-at:triggered:v1` with `{ limit, tokens }`, emitted just before a
  limit-triggered compaction starts (Pi itself labels it a manual compaction).
