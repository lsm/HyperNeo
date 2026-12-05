# Remote Control link gate

A Claude Desktop "open session" link may reach a client only right after HyperNeo has read, from Claude Desktop's own native tool, that Remote Control is on for that session. The human never has to ask for it. Cards show the session's state, not a URL. A one-line note appears only when Desktop has refused or the human must act.

## Why the current path leaks dead links

- Quitting Claude Desktop turns Remote Control off for every session. A session reconnects only after it runs a turn ("Remote Control requires an active session. Send a message first").
- `claudeRemoteLink(record)` builds the link and `work.status.remoteControl` from the record file: `remoteControlUserEnabled !== false` and the last `bridgeSessionIds` entry. The record keeps old bridge ids after a quit, so the flag still says on.
- `readNeoSessionSource` asks for Remote Control only when `follow` is true and `work.status` says off. After a quit it says on, so nothing is asked and the stale link is published.
- `turnRemoteControlOn` confirms with `awaitRecord(... claudeRemoteLink)`. The same stale bridge id makes that check pass at once.
- `work.remoteControl` never reaches Desktop for such a session: `requireDisconnectedTarget` returns "already set" when `claudeRemoteLink(record)` finds the stale id (#12441).
- The question card mounts the live session control only when the stored source already has a link (`NeoAskTodos.tsx`, `question.sourceSession?.link`). A question saved without a link never picks one up; one saved with a stale link keeps it.

## The rule: a URL only from a fresh native read

The record file cannot tell HyperNeo when a running session's Remote Control drops, and no Desktop event is known to signal it. So nothing caches "on" for exposure:

- Card, question, publication and `neo.session.link` responses carry the session reference and a state (`on`, `off`, `connecting` or a note), never a URL. Stored question and publication URLs for `claude-desktop` sources are ignored.
- Only `neo.session.follow`, which the web card already calls when the human taps Open, returns a URL. It runs the ensure, then a native read, and returns the URL only when that read, made during this call, says on.
- The web card keeps a followed URL (`ready`) for at most 60 seconds and drops it on any `neo.session.link.changed` event for the session. An open card therefore never holds a URL that outlived the read behind it.

The `state` shown on a card comes from the last native read and the live probe. It can be stale, but it never carries a URL, so a stale state costs one tap that re-checks, never a dead link.

## Reading the native result

The helper is asked, through the existing `sendClaudeMessage` path, to call the native `mcp__ccd_session_mgmt__get_session` tool for the target and nothing else. Its chat reply is never read.

The read is bound to that one request by the delivery receipt `sendClaudeMessage` already returns (`receipt.executionId`, `receipt.inputId`). The parser uses the same window as `claudeInputEvidence`: the helper transcript rows after the row whose `uuid` is `receipt.inputId`, up to that turn's end. In that window it takes the assistant `tool_use` with that tool name and an input `session_id` equal to the target, then the `tool_result` with the matching `tool_use_id`, and parses it with a zod schema.

- `remoteControlActive: true` is **on**.
- `remoteControlActive: false` is **off**.
- No receipt, a receipt for another execution, no matching call in the window, an error result, or JSON that does not parse is **unavailable**. It is never on.

A late result from an earlier request lies in that earlier request's turn, so it is outside the window.

The URL comes from the native result if it names the bridge or URL. Otherwise it is the record's last bridge id read after the confirming result. Slice 1 captures real helper transcript rows for true, false and unavailable, and a reconnect with old bridge ids still in the record, to show which source holds the active bridge.

## The ensure

One superpipe pipeline in `packages/daemon/src/lib/drivers/`, `claude-remote-control-ensure`, behind `work.remoteControl`. It replaces `requireDisconnectedTarget`, so a stale bridge id never short-circuits a request. The order is today's request flow with a native read added:

1. **Read** records and the live probe.
2. **Decide** with pure `planRemoteControl(record, live, lastRead, explicit)`:
   - `pending`: a turn runs outside Desktop (`requireNoOutsideTurn`), Desktop is not running or at its cap, or the session waits on a permission prompt. Stop and keep `connecting`.
   - `leaveOff`: `remoteControlUserEnabled === false` and the call is a background warmup. Stop with state `off`; no note. A tap (`explicit`) is the human asking for it, so it goes on.
   - `needsWake`: Desktop does not run the session.
   - `verify`: Desktop runs it.
3. **Free a slot** with `planDesktopSlot` and `freeDesktopSlots` before any wake, as `runClaudeRemoteControlRequest` does today.
4. **Wake** if needed: one `CLAUDE_RC_ACTIVATE` no-op through `relayWake` with a new send limit of 1, then `waitUntilLive`. The no-op never carries a task and is sent only to an idle session.
5. **Read** natively. On off, send `CLAUDE_RC_TOGGLE_REQUEST` once and read again.
6. **Outcome**: on; or off after a delivered switch and a correlated read, which is a demonstrated refusal; or unavailable, which stays `connecting`.

Concurrent ensures for one session share one in-flight promise, like `pendingWakes`.

## Who starts it

- `warmLinkedSession`, already called when a card, question or publication is created, with its existing `warmingSessionLinks` dedupe. This is the only background entry point.
- `neo.session.follow` on tap, as the explicit request.
- The session watcher, which already polls `work.status` for linked sessions. It calls `warmLinkedSession` when a `connecting` session changes from any pending condition: an outside turn ends (with or without a Desktop process), a Desktop process appears or changes, or a permission prompt is answered. An `unavailable` read is retried on the watcher's next poll, not turned into a note.

The existing `neo.session.link.changed` event, keyed by worker reference, pushes each new state to open cards.

## The note

Only these replace the Open button's state with a note:

| Outcome                                                | Note                                                                                |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| Native switch refused, or off after a delivered switch | "Claude Desktop did not turn on Remote Control for this session. Turn it on there." |
| Waiting on a permission prompt after a tap             | "This session is waiting for approval in Claude Desktop. Answer it there."          |

A later read that says on clears the note.

## Questions and publications

- The question card mounts `NeoPublicationSession` for every `claude-desktop` source, whether or not it has a stored link, so it subscribes to `neo.session.link.changed` and opens through `neo.session.follow`.
- Publication list reads use the probe and last read only. They never run the ensure inline.

## Slices

1. Pin: capture real helper transcript rows for `get_session` true, false and unavailable, and a reconnect with old bridge ids in the record; tests for today's quit case (`remoteControl: true` from a stale bridge, `work.remoteControl` "already set").
2. Build: the receipt-bound native read with those fixtures, including a late result from a preceding request that must be rejected, and `planRemoteControl`.
3. Wire: the ensure behind `work.remoteControl` and `neo.session.follow` in place of `requireDisconnectedTarget`, with the `relayWake` send limit. Closes #12441.
4. Wire: URL-free card, question and publication sources, the question card mount, the watcher transitions and the `ready` expiry, with a recovery check that starts from an outside turn ending with no Desktop process.

The sweep's in-memory turn-off list (#12441) no longer decides anything here: a background warmup leaves a `remoteControlUserEnabled === false` session off whoever switched it, and a tap turns it on.
