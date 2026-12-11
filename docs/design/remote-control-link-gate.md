# Remote Control link gate

HyperNeo opens a Claude Desktop session on claude.ai only right after it has read that Remote Control is on for that session, from the session's own running process or from Claude Desktop's native tool.

This applies to `claude-desktop` sources only. Other adapters keep their links as they are.

## Why a stored link is not enough

Claude Desktop's session record keeps old bridge ids after Remote Control disconnects, for example when the app quits. A link built from the record alone can be dead, so a stored record never counts as "on".

## The rule: each Open checks first

- `neo.session.link`, question sources and publications carry the session reference and, when known, the last state and its detail. For Claude Desktop their link is always null.
- Every tap on Open on a question or publication calls `neo.session.follow`, which runs the ensure below. It returns a URL only when a read made by that ensure says on. A call that joins an ensure already under way shares its result, so that read can be from before the call began.
- In a browser, the tap opens a blank tab at once, with `opener` cleared, because the read is async and a tab needs the user's gesture. It then points that tab at the URL, or closes it when there is none. The native app waits for the result and hands over the URL.
- A state on a card can be stale. The next tap checks again.
- Posting or reading a link never turns Remote Control on. Only `neo.session.follow`, `work.remoteControl` and the retries below do.
- A todo's own Open link and the link in turn and needs-you reports are the local `claude://` link. They open Claude Desktop, not the Remote Control bridge.

## The ensure

`claude-remote-control-ensure` in `packages/daemon/src/lib/drivers/claude-remote-control.ts` runs on the daemon that owns the session, behind `work.remoteControl`. Concurrent calls for one session share one run.

1. **Read** the Desktop records and the live Claude processes.
2. **Running process.** If the session's own process records a link, return it (next section).
3. **Opt-out.** For an open record with a CLI session, `remoteControlUserEnabled === false` returns `off`, with no request. An archived record, or one without a CLI session, is rejected first. HyperNeo's own helper sessions return `off` too. HyperNeo never turns Remote Control off.
4. **Outside turn.** If a process outside Claude Desktop runs the session, stop as `busy`.
5. **Slot.** `planDesktopSlot` decides whether Desktop has room. If not, `freeDesktopSlots` asks the helper to archive released workers that have been idle for a while and that no person has written to. Workers the person turned Remote Control on for are never archived for this. With no slot to free, stop as `busy`.
6. **Wake.** If Desktop does not run the session, the helper forwards one no-op message (`CLAUDE_RC_ACTIVATE`) to start it.
7. **Native read.** If it says off, ask the helper once to turn Remote Control on, then read again at most twice, after 5 s and 20 s.
8. **Answer.** On returns the URL built from the newest bridge id in the Desktop record. Captured reconnects show Desktop appends the new id there. With no valid id, no URL is returned.

Any other end is a rejection with a reason and a detail, never a URL.

## The running process answers first

A native read needs a helper turn and takes several seconds. A running Claude process keeps its current bridge id in its registration file and clears it when Remote Control is turned off. The ensure returns that link when all of these hold:

- the session is not archived, is not a helper, and the person has not turned Remote Control off;
- exactly one live process runs the session, and Claude Desktop owns it;
- the registration names that process and session, and its start time equals, to the second, the start time the OS reports for the process id. A process that has exited does not match;
- the registration has a valid bridge id.

Anything else goes on to the next step of the ensure.

Known limit, accepted for speed: if the bridge breaks without Remote Control being turned off, for example because another device took it over, the registration still says on and Open can lead to a dead link. The full check would report that state as off.

Also accepted: start times are compared to the second, so a process id reused within the same second as the recorded start would still match. This is very unlikely.

## Reading the native result

The helper is asked, through `sendClaudeMessage`, to call the native `mcp__ccd_session_mgmt__get_session` tool for the target and nothing else. Its chat reply is never read.

The read is bound to that request by its delivery receipt. `claudeReceiptTurn` finds the helper transcript row whose `uuid`, or whose peer message id, is `receipt.inputId`, and takes the rows after it up to the turn's end or the next input. In that window the reader takes the `tool_use` with that tool name and target, then the `tool_result` with the matching id.

- `remoteControlActive: true` is **on**.
- `remoteControlActive: false` is **off**.
- No receipt, a receipt for another execution, no matching call, a tool error, or a result that does not parse is **unavailable**. It is never on.

A late result from an earlier request lies in that request's turn, so it is outside the window.

## States and retries

The owner keeps each session's last result in memory, without a URL. `work.status` reports it as `remoteControl`, with `remoteControlDetail` for a rejection. It is unknown after a restart.

- **on** and **off** come from the ensure.
- **connecting** is a failure that can clear on its own: `busy`, `unreachable`, or a check that could not run.
- **refused** is every other rejection, such as a native refusal, a permission denial, a state the helper could not confirm, or a switch that did not take effect.

The Open control shows the detail under the button. A `refused` state with no detail shows a general line asking the person to turn Remote Control on in Claude Desktop.

Two things retry:

- `SessionLinkRetry` follows a `connecting` session again after 1, 2 and 5 minutes, then every 10 minutes. It stops on `on`, `off` or `refused`, or when no open card, recent publication or link hold names the session. It goes through the routed `work.remoteControl`, so local and attached sessions work alike.
- When the helper is waiting for a native approval in Claude Desktop, the owner keeps the request and runs it again once the helper is idle.

A follow, retry or resumed request that yields a state sends `neo.session.link.changed`, and open cards read the state again.
