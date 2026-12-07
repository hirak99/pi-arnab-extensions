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

## Use

```
/compact-at 250k      compact when a run ends with the context at 250k or more
/compact-at           show the limit and the current context size
/compact-at off       remove the limit
```

`250k`, `1.5m` and plain numbers are accepted; the minimum is 50k, because a
compaction keeps a summary plus the recent tail and a smaller limit would
compact every run.

## How it behaves

- **When:** only after a run has fully settled (`agent_settled`), never in the
  middle of one. Compacting aborts a running turn, so a long autonomous run can
  go past the limit before it is checked; this is a soft target, not a hard cap.
- **Skipped:** when you aborted the run (Escape), when messages are queued (another
  run follows and checks again), and while Pi reports the size as unknown (right
  after a compaction, until the next response).
- **Per session:** the limit is saved in the session (a custom entry), so it
  survives `/reload` and resuming. A new session starts with none; a fork keeps it.
- **Setting it while idle:** if the context is already over the new limit, it
  compacts straight away.
- **Announced:** one notice, "Compacting: context reached your 250k limit (262k)…".
- **Give up:** if two limit-triggered compactions in a row still leave the session
  over the limit, it warns once and stops until the limit changes or the context
  drops below it.

## Events for other extensions

All on `pi.events`; no import needed.

- `pi-compact-at:request:v1` with `schema_version: "pi-compact-at.extension-request.v1"`,
  a `request_id`, and `operation`: `status`, or `set` with `limit` (tokens, or
  `null` to remove) or `text` (as typed: `250k`, `off`). Answered on
  `pi-compact-at:response:v1` with `ok` and `result: { limit, min }`, or `ok: false`
  and `error`. It answers once the session's saved limit is known (after
  `session_start`); before that there is no answer, so ask again.
- `pi-compact-at:changed:v1` with `{ limit }`, whenever the limit changes.
- `pi-compact-at:triggered:v1` with `{ limit, tokens }`, emitted just before a
  limit-triggered compaction starts (Pi itself labels it a manual compaction).
