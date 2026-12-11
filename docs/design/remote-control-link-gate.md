# Remote Control link gate

A Claude Desktop "open session" link may be opened only right after HyperNeo has read that Remote Control is on for that session, from the session's own running process or from Claude Desktop's native tool. The human never has to ask for it. Claude Desktop cards show the session's state, not a URL. A one-line note appears only when Desktop has refused.

This applies to `claude-desktop` sources only. Other adapters keep their links as they are.

## Why the current path leaks dead links

- Quitting Claude Desktop turns Remote Control off for every session. A session reconnects only after it runs a turn ("Remote Control requires an active session. Send a message first").
- `claudeRemoteLink(record)` builds the link and `work.status.remoteControl` from the record file: `remoteControlUserEnabled !== false` and the last `bridgeSessionIds` entry. The record keeps old bridge ids after a quit, so the flag still says on.
- `readNeoSessionSource` asks for Remote Control only when `follow` is true and `work.status` says off. After a quit it says on, so nothing is asked and the stale link is published.
- `turnRemoteControlOn` confirms with `awaitRecord(... claudeRemoteLink)`. The same stale bridge id makes that check pass at once.
- `work.remoteControl` never reaches Desktop for such a session: `requireDisconnectedTarget` returns "already set" when `claudeRemoteLink(record)` finds the stale id (#12441).
- The card opens `source.link` directly when `source.remoteControl === true`, and the question card mounts the session control only when the stored source has a link (`NeoAskTodos.tsx`). A stale stored link is opened; a missing one never appears.
- The todo runner's needs-you report (`neoTodoNeedsYouNote`) and every turn report's `Worker:` line (`deliverNeoTurnReport`) embed `live.remoteLink` first, so Neo can relay the stale bridge URL to the human. `WorkDelivery.remoteControl` (`withRemoteControl`) stamps the same record-derived boolean on every send.

## The rule: each Open checks first

No Desktop event is known to signal that a running session lost Remote Control, so nothing is cached as "on":

- Claude Desktop card, question, publication and `neo.session.link` responses carry the session reference and a state (`on`, `off`, `connecting` or a note), never a URL. Stored URLs for these sources are ignored.
- Every tap on Open calls `neo.session.follow`, which runs the ensure, and returns a URL only when a read made during this call says on. The tap opens that URL and nothing else. There is no `ready` state and no second tap.
- A browser needs the user's gesture to open a tab, and the read is async. So the tap opens a blank tab synchronously (with `opener` cleared), then points it at the confirmed URL, or closes it and shows the state if the read did not say on. The native app handoff (`handoffNativeSessionLink`) needs no gesture and simply waits for the result.
- The Claude Desktop adapter stops emitting `remoteLink` in its work summary, so the needs-you report and the turn report fall back to `live.link`, the local `claude://` link. `WorkDelivery.remoteControl` carries the owner's ensure state (below) instead of the record-derived boolean. The local Desktop link and the session notice's native Open stay as they are: they open Desktop on this Mac, not the Remote Control bridge.

The state on a card can be stale, but it never carries a URL. A stale state costs one tap that re-checks.

## The running process answers first

A native read needs a helper turn and takes several seconds. A running Claude process keeps its current bridge id in its registration file and clears it when Remote Control is turned off. So the ensure reads that file first and returns its link when all of these hold:

- the session is open and the person has not turned Remote Control off;
- exactly one live process runs the session, and Claude Desktop owns it;
- the registration names that process and session, and its start time equals, to the second, the start time the OS reports for the process id. A process that has exited never matches;
- the registration has a valid bridge id.

Anything else runs the full check below.

Known limit, accepted for speed: if the bridge breaks without Remote Control being turned off, for example because another device took it over, the registration still says on and Open can lead to a dead link. The full check would report that state as off.

Also accepted: start times are compared to the second, so a process id reused within the same second as the recorded start would still match. This is very unlikely.

## Reading the native result

The helper is asked, through the existing `sendClaudeMessage` path, to call the native `mcp__ccd_session_mgmt__get_session` tool for the target and nothing else. Its chat reply is never read.

The read is bound to that request by the delivery receipt `sendClaudeMessage` already returns (`receipt.executionId`, `receipt.inputId`), using the same window as `claudeInputEvidence`: the helper transcript rows after the row whose `uuid` is `receipt.inputId`, up to that turn's end. In that window it takes the assistant `tool_use` with that tool name and an input `session_id` equal to the target, then the `tool_result` with the matching `tool_use_id`, and parses it with a zod schema.

- `remoteControlActive: true` is **on**.
- `remoteControlActive: false` is **off**.
- No receipt, a receipt for another execution, no matching call in the window, or JSON that does not parse is **unavailable**. It is never on.

A late result from an earlier request lies in that earlier request's turn, so it is outside the window.

## The URL waits for proof of the active bridge

A native "on" says Remote Control is connected. It does not say which bridge id is the live one, and the record's last bridge id is what went wrong in the first place. So no URL is returned until slice 1 proves, from captured data, where the active bridge id comes from: a field of the native result, or a record field that is shown to change to the live id on every reconnect while old ids remain. If slice 1 finds no such source, the wiring stops and the design comes back for review.

## The ensure

One superpipe pipeline in `packages/daemon/src/lib/drivers/`, `claude-remote-control-ensure`, behind `work.remoteControl` and `neo.session.follow`. It keeps today's opt-out rule and today's slot flow, and changes only how "on" is decided:

1. **Read** records and the live probe, then answer from the running process when it records a link (above).
2. **Opt-out, as today.** `remoteControlUserEnabled === false` for a session the sweep did not turn off (`offAskedAt`) stays off: state `off`, no note, no request, for both warmup and tap. This is `requireDisconnectedTarget`'s existing distinction without its stale-link shortcut.
3. **Outside turn.** A turn running outside Desktop (`requireNoOutsideTurn`) stops with `connecting`.
4. **Slot.** `planDesktopSlot` decides, as today, whether a slot can be freed; `freeDesktopSlots` frees it before any wake. Only when the planner says no slot can be freed does the ensure stop with `connecting`.
5. **Wake** if Desktop does not run the session: one `CLAUDE_RC_ACTIVATE` no-op through `relayWake` with a new send limit of 1, then `waitUntilLive`. The no-op never carries a task and goes only to an idle session.
6. **Read** natively. On off, send `CLAUDE_RC_TOGGLE_REQUEST` once, then read again at most twice (after 5 s and 20 s). Each native read is a helper turn, so there is no 30-read poll.
7. **Outcome:**
   - on: the URL (subject to the bridge proof above).
   - the native switch tool returned a correlated, definitive refusal in the helper's turn: **refused**, with a note. A temporary tool error is unavailable.
   - still off at the end of the budget, or unavailable: `connecting`. A switch that was delivered but has not taken effect yet is not a refusal.

Concurrent ensures for one session share one in-flight promise, like `pendingWakes`.

## What retries a connecting card

- `warmLinkedSession` runs the ensure when a card, question or publication is created, with its existing `warmingSessionLinks` dedupe. Its condition changes from "has a link and `remoteControl === false`" to "is a Claude Desktop source and not `on`".
- The ensure always runs on the owner daemon. Its typed outcome crosses the daemon boundary through the existing routed `work.remoteControl` (`remoteControlWork`, `forwardWork`): `RemoteControlWorkResultSchema` grows from `{ delivered }` to `{ delivered, state: 'on' | 'off' | 'connecting' | 'refused', url? }`, with `url` only for `on`. `readNeoSessionSource` takes the URL from that result alone, never from `work.status`.
- The owner keeps each session's last ensure state in memory (URL-free) and `work.status` reports it as `remoteControl: 'on' | 'off' | 'connecting' | 'refused'`, unknown after a restart. The flag is no longer derived from the record.
- The session watcher is not the retry source: it lists local sessions only and skips todo-followed ones. Instead, `warmLinkedSession` keeps each linked Desktop ref whose ensure ended `connecting` in memory, beside `warmingSessionLinks`, and runs the ensure again on a backoff: 1, 2, 5 and 10 minutes, then every 10 minutes. Because the ensure goes through the routed `work.remoteControl`, this works for local and attached refs alike, and covers an outside turn ending, a permission prompt answered and a slot freed elsewhere. A ref leaves the list when the ensure ends `on`, `off` or `refused`, or when no open card, question or publication links it.
- The existing `neo.session.link.changed` event, keyed by worker reference, pushes each new state to open cards.

## The note

Only a native refusal shows a note: "Claude Desktop refused to turn on Remote Control for this session. Turn it on there." A later read that says on clears it.

## Slices

1. Probe and pin (prerequisite for slice 3): capture real helper transcript rows for `get_session` true, false and unavailable, and for the native switch on an adopted session: accepted, delivered but not yet effective, and refused. Capture a reconnect with old bridge ids still in the record and show which source names the active bridge. Add tests for today's quit case (stale `remoteControl: true`, "already set", and the stale bridge URL in the needs-you and turn reports).
2. Build: the receipt-bound native read with those fixtures, including a late result from a preceding request that must be rejected, and the pure plan.
3. Wire, in one slice so the gate and a usable Open land together: the ensure behind `work.remoteControl` and `neo.session.follow` in place of `requireDisconnectedTarget`'s stale-link check, the `relayWake` send limit, URL-free Claude Desktop sources, the one-tap Open with the reserved tab, the question card mount for every Desktop source, the warmup condition, the typed routed outcome, `work.status` and `WorkDelivery` state, the backoff retry, no Desktop `remoteLink`, and the prompt edits in `work.remoteControl.md`, `work.send.md` and `computer-use/instructions.md`, which today tell Neo to wait for `remoteControl: true`. It fixes the stale-id half of #12441; the restart half stays there. Tests cover a same-`pid` disconnect between taps, an outside turn ending with no Desktop process, and the same Open and recovery (outside turn, cap block) on an attached daemon.
