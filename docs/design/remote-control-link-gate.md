# Remote Control link gate

A card, question or publication may show a Claude Desktop "open session" link only after HyperNeo has confirmed, from Claude Desktop's own state, that Remote Control is on for that session. The human never has to ask for it. While HyperNeo is still working on it, the session shows as "connecting". A one-line note replaces the link only when Remote Control truly cannot be turned on.

## Why the current path leaks dead links

- Quitting Claude Desktop turns Remote Control off for every session. A session reconnects only after it runs a turn ("Remote Control requires an active session. Send a message first").
- `claudeRemoteLink(record)` builds the link and `work.status.remoteControl` from the record file: `remoteControlUserEnabled !== false` and the last `bridgeSessionIds` entry. The record keeps old bridge ids after a quit, so the flag still says on.
- `readNeoSessionSource` asks for Remote Control only when `follow` is true and `work.status` says off. After a quit it says on, so nothing is asked and the stale link is published.
- `turnRemoteControlOn` confirms with `awaitRecord(... claudeRemoteLink)`. The same stale bridge id makes that check pass at once.
- `work.remoteControl` never reaches Desktop for such a session: `requireDisconnectedTarget` returns "already set" when `claudeRemoteLink(record)` finds the stale id (#12441).
- The sweep remembers its own turn-offs only in memory (`offAskedAt`). After a daemon restart, a session the sweep turned off reads as "switched off by the human", so it is left off for good (#12441).
- The question card mounts the live session control only when the stored source already has a link (`NeoAskTodos.tsx`, `question.sourceSession?.link`). A question saved without a link never picks one up; one saved with a stale link keeps it.

## What counts as "confirmed on"

A confirmation is a native `get_session` result for the target with `remoteControlActive: true`, read by HyperNeo's own code (below). It is stored as `{ sessionId, pid, bridgeId, userEnabled, at }`, where `pid` is the Desktop process from `probeLiveClaudeSessions` and `bridgeId` and `userEnabled` are the record's last bridge id and `remoteControlUserEnabled` at that moment.

It stays valid only while all three still match the current probe and record. Any change drops it: app quit or relaunch (new or missing `pid`), a new bridge, or the human's switch in Desktop (`remoteControlUserEnabled` changes). The bridge id builds the URL, and the URL is only shown under a confirmation that names that same bridge id.

Slice 1 must prove that switching Remote Control off by hand in a running session changes the record (same `pid`, on → off → on, old bridge still on disk). If it does not, the record is not a reliable invalidation signal, and the resolver instead requires a confirmation read within the last minute before it exposes a URL.

## Reading the native result

The helper is asked, through the existing `sendClaudeMessage` path, to call the native `mcp__ccd_session_mgmt__get_session` tool for the target. Its chat reply is never read.

After the request is delivered, the daemon reads the helper session's transcript with the same JSONL reader as `claude-turn-facts.ts`. It looks for an assistant `tool_use` with that tool name, an input `session_id` equal to the target, and a timestamp after the request was sent. It then takes the `tool_result` with the matching `tool_use_id` and parses its JSON with a zod schema.

- `remoteControlActive: true` is **on**, and the confirmation is stored.
- `remoteControlActive: false` is **off**.
- No matching call within the poll budget (30 × 2 s), an error result, or JSON that does not parse is **unavailable**. It is never on.

## Two paths: one read-only resolver, one background ensure

**Resolver (read-only).** `work.status.remoteControl`, `withRemoteControl` and `readNeoSessionSource` return on, and a URL, only for a valid confirmation. Otherwise they return `connecting` or the stored note, never a URL. They never send anything to Desktop. Card, question, publication and follow responses all go through it on the server, so no client receives an unconfirmed URL.

**Ensure (background, effects).** One superpipe pipeline in `packages/daemon/src/lib/drivers/`, `claude-remote-control-ensure`, behind `work.remoteControl`. It replaces `requireDisconnectedTarget`, so a stale bridge id never short-circuits an explicit request. It is started only by:

- the existing `warmLinkedSession` when a card, question or publication is created, or when a resolver read finds no valid confirmation (deduplicated by the existing `warmingSessionLinks` set);
- an explicit follow;
- the session watcher's retry trigger (below).

Concurrent ensures for one session share one in-flight promise, like `pendingWakes`.

## The ensure flow

The order is today's request flow, with the stale-id gate replaced and a native confirm added:

1. **Read** records, the live probe and the stored confirmation.
2. **Decide** with pure `planRemoteControl(record, live, confirmed, sweptOff)`:
   - `on`: valid confirmation. Stop.
   - `pending(reason)`: a turn runs outside Desktop (`requireNoOutsideTurn`), or Desktop is not running. Stop and keep `connecting`.
   - `humanOff`: `remoteControlUserEnabled === false` and no sweep turn-off is recorded (below). Stop with the note.
   - `needsWake`: Desktop does not run the session.
   - `verify`: Desktop runs it with a bridge id, but no valid confirmation.
   - `needsSwitch`: Desktop runs it with no bridge id, or the last confirm read said off.
3. **Free a slot** with `planDesktopSlot` and `freeDesktopSlots` before any wake, as `runClaudeRemoteControlRequest` does today.
4. **Act** once:
   - `needsWake`: send one `CLAUDE_RC_ACTIVATE` no-op through `relayWake`, then `waitUntilLive`. `relayWake` gains a send limit; the ensure passes 1, so the no-op is never sent twice. Then re-plan.
   - `needsSwitch`: send `CLAUDE_RC_TOGGLE_REQUEST` through the helper.
   - `verify`: nothing.
5. **Confirm** with the native read above.
6. **Re-plan once.** Off after `verify` or a wake goes to `needsSwitch`. Off after a switch, or unavailable twice, ends as `exhausted`. At most one no-op and one switch per ensure.

The no-op text never carries a task, and it is sent only when the session is idle and not waiting on a permission prompt.

## Connecting, and the retry trigger

`connecting` covers every state that can still resolve by itself: the ensure is in flight, a turn runs outside Desktop, Desktop is not running or at its session cap, or the session waits on a native permission prompt.

The session watcher already polls `work.status` for linked sessions. When a linked Desktop session that is `connecting` reads as idle and owned by Desktop, the watcher calls `warmLinkedSession` for it. A new Desktop `pid` for that session does the same. The existing `neo.session.link.changed` event, keyed by worker reference, then pushes the result to every open card.

## The note

A note replaces the link only when the human must act or recovery is exhausted:

| Outcome                                     | Note                                                                                            |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `humanOff`                                  | "Remote Control is off for this session in Claude Desktop. Turn it on there."                   |
| Native switch refused (helper tool refusal) | "Claude Desktop refused to turn on Remote Control for this session. Turn it on there."          |
| `exhausted`                                 | "Claude Desktop did not connect this session. Open it in Desktop and switch Remote Control on." |

A later ensure that reaches `on` clears the note and shows the link.

The sweep's turn-offs are recorded in the daemon database (session id and time), and the ensure deletes that row once it confirms on. This is the only fact here no other table holds. Because it survives restarts, `humanOff` is never inferred for a session the sweep turned off. Slice 1 also checks whether a Desktop quit writes `remoteControlUserEnabled: false`; if it does, a quit must not read as `humanOff`, and the plan uses the bridge and `pid` change to tell them apart.

## Questions and publications

- Every `claude-desktop` question source, new or already saved, is resolved by worker reference through the resolver. A stored URL is ignored.
- The question card mounts `NeoPublicationSession` for every `claude-desktop` source, whether or not it has a link, so it subscribes to `neo.session.link.changed` and shows `connecting` until the link arrives.
- Publication list reads use the resolver only. They may trigger the deduplicated warmup but never run the ensure inline.

## Slices

1. Pin: tests for the quit case (bridge id present, no Desktop process) showing today's stale `remoteControl: true` and `work.remoteControl` returning "already set"; a recorded same-`pid` on → off → on record sequence; a recorded quit record.
2. Build: the native `get_session` read from the helper transcript, with fixtures for true, false and unavailable, plus `planRemoteControl`. First runnable slice.
3. Build: the durable sweep turn-off record (migration, write in the sweep, read in the plan).
4. Wire: the ensure behind `work.remoteControl` in place of `requireDisconnectedTarget`, the `relayWake` send limit, and the resolver for `work.status`. Closes #12441.
5. Wire: `readNeoSessionSource`, question and publication sources through the resolver, the watcher retry, and `connecting` and the notes in the web cards.
