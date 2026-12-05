# Remote Control link gate

A card, question or publication may show a Claude Desktop "open session" link only after HyperNeo has confirmed, from Claude Desktop's own state, that Remote Control is on for that session. The human never has to ask for it. If it truly cannot be turned on, the card shows a one-line note instead of a dead link.

## Why the current path leaks dead links

- Quitting Claude Desktop turns Remote Control off for every session. A session reconnects only after it runs a turn ("Remote Control requires an active session. Send a message first").
- `claudeRemoteLink(record)` builds the link and `work.status.remoteControl` from the record file: `remoteControlUserEnabled !== false` and the last `bridgeSessionIds` entry. The record keeps old bridge ids after a quit, so the flag still says on.
- `readNeoSessionSource` asks for Remote Control only when `follow` is true and `work.status` says off. After a quit it says on, so nothing is asked and the stale link is published.
- `turnRemoteControlOn` confirms with `awaitRecord(... claudeRemoteLink)`. The same stale bridge id makes that check pass at once.
- `work.remoteControl` never reaches Desktop for such a session: `requireDisconnectedTarget` returns "already set" when `claudeRemoteLink(record)` finds the stale id (#12441).
- The sweep remembers its own turn-offs only in memory (`offAskedAt`). After a daemon restart, a session the sweep turned off reads as "switched off by the human", so it is left off for good (#12441).
- Earlier work (holds for linked workers, Remote Control on at publish) keeps the idle sweep from turning a linked worker off. It does not detect that Desktop itself turned it off.

## What counts as "confirmed on"

Two facts, both read at the time of the check:

1. **Desktop runs the session now.** `probeLiveClaudeSessions` shows the session with `owner: 'desktop'` and a `pid`. Desktop cannot serve Remote Control for a session whose process is not running, so a missing or non-Desktop process is a certain "off". This read is local and cheap.
2. **Desktop says it is connected.** The Desktop helper calls the native `get_session` tool for that session and returns its result verbatim. HyperNeo parses `remoteControlActive` from that JSON. Only `true` counts. A reply that does not parse counts as unknown, never as on.

The record file's bridge id is still where the link URL comes from, but it is never evidence that the link works.

A confirmation is remembered as `{ sessionId, pid, at }`. It stays valid while the same Desktop `pid` keeps running the session, so later renders need only fact 1. A new or missing `pid` (app quit, relaunch, crash) drops it.

## The pipeline

One superpipe pipeline in `packages/daemon/src/lib/drivers/`, `claude-remote-control-ensure`, used by `work.remoteControl`. Effects sit at the edges; every decision is a pure function over what was read.

1. **Read** records, the live probe and the remembered confirmation.
2. **Decide** with pure `planRemoteControl(record, live, confirmed)`, which returns one of:
   - `on`: confirmation remembered for the current `pid`. Stop.
   - `verify`: Desktop runs it and a bridge id exists, but there is no confirmation for this `pid`.
   - `needsTurn`: Desktop does not run the session.
   - `needsSwitch`: Desktop runs it and the last `get_session` said off.
   - `blocked(reason)`: the human switched it off in Desktop (`remoteControlUserEnabled === false` and no sweep turn-off is recorded for it, see below); the session is waiting on a native permission prompt; a turn runs outside Desktop (`requireNoOutsideTurn`).
3. **Act** on the plan, once each:
   - `needsTurn`: send the no-op turn (below) through the existing `relayWake`, then wait until Desktop runs it (`waitUntilLive`).
   - `needsSwitch`: free a slot if needed (`planDesktopSlot`, `freeDesktopSlots`), then send `CLAUDE_RC_TOGGLE_REQUEST` through the helper.
   - `verify`: nothing yet.
4. **Confirm**: ask the helper for `get_session`, poll up to the existing follow budget (30 × 2 s). Record the confirmation only on `remoteControlActive: true` for a Desktop `pid`.
5. **Re-plan once.** If still off after a turn, go to `needsSwitch`; if still off after a switch, stop with `blocked('not_connected')`. At most one no-op turn and two switch requests per ensure.

Concurrent ensures for one session share one in-flight promise, like `pendingWakes` today.

The ensure replaces `requireDisconnectedTarget` for `work.remoteControl`. A stale bridge id never short-circuits it: an explicit request reaches Desktop unless the plan is `on`.

The idle sweep records each turn-off it sends in the daemon database (session id and time), and the ensure clears that row once it confirms on. This is the only fact here no other table holds. It survives restarts, so a session the sweep turned off is turned back on, and a session switched off by the human stays off.

## No-op turn rule

- Send it only when the plan is `needsTurn` and the session is idle: not running, not waiting on a permission prompt, no outside turn.
- The text is always `CLAUDE_RC_ACTIVATE` ("reply only ok, keep your task"). It never carries a task.
- At most one per ensure, and none if a no-op was sent to the same session in the last 10 minutes and the switch still failed. That case is `blocked('not_connected')`.
- A session that is already running a turn in Desktop needs no no-op; it goes straight to `needsSwitch` or `verify`.

## The gate before a link is shown

- `readNeoSessionSource` runs the ensure for every `claude-desktop` ref, not only when `follow` is true, and sets `remoteControl` and `link` from its outcome, never from the record file.
- `work.status.remoteControl` and `withRemoteControl` report on only when fact 1 holds and a confirmation exists for that `pid`. This removes the stale flag for every other reader.
- Card, question and publication renders (`presentPublications`, `readQuestionSource`, `neo.session.link`) show the remote link only for `on`. Otherwise they show the session as "connecting" with no link, start the ensure through `warmLinkedSession`, and the existing `neo.session.link.changed` event swaps in the link when it is confirmed.
- The ensure runs when a card or publication is created, so the link is normally confirmed before anyone sees the card.

## The rare-failure note

Only a `blocked` outcome produces a note. It replaces the link and says what is wrong and what to do, in one line:

| Reason                                    | Note                                                                                            |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Switched off by the human                 | "Remote Control is off for this session in Claude Desktop. Turn it on there."                   |
| Waiting on a permission prompt            | "This session is waiting for approval in Claude Desktop. Answer it there."                      |
| Turn running outside Desktop              | "This session is running outside Claude Desktop. The link appears when that turn ends."         |
| Desktop not running or at its session cap | "Claude Desktop is not running or is full. Open it; the link appears by itself."                |
| `not_connected`                           | "Claude Desktop did not connect this session. Open it in Desktop and switch Remote Control on." |

The note is cleared and the link shown as soon as a later ensure reaches `on`.

## Slices

1. Pin: tests for the quit case (bridge id present, no Desktop process) showing today's stale `remoteControl: true` and `work.remoteControl` returning "already set".
2. Build: `planRemoteControl` and the `get_session` confirmation read, with the helper prompt.
3. Build: the durable sweep turn-off record (migration, write in the sweep, read in the plan).
4. Wire: the ensure pipeline behind `work.remoteControl` in place of `requireDisconnectedTarget`, and the derived `work.status` flag. Closes #12441.
5. Wire: `readNeoSessionSource` gate, "connecting" state and the notes in the web card.
