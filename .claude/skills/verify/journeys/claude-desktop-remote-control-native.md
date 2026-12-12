# Claude Desktop Remote Control native probe

Use disposable sessions in a disposable folder. Adopt a CLI-created target
into Claude Desktop, then send the helper a request through `sendClaudeMessage`
to look up that exact target with `mcp__ccd_session_mgmt__get_session`. Read
the native call and result in the turn that starts at the delivery receipt's
input row. Repeat with a nonexistent ID to capture the native error.

Ask the helper to enable Remote Control on the adopted target before the
target has run a Desktop turn. Capture the native refusal. If Desktop asks
for tool permission, use the one-time approval for that exact disposable target.
An interrupted or denied permission prompt cannot establish a Desktop refusal.

Run a no-op turn in the target and retry the switch. Capture the switch response
and a subsequent native read. An accepted switch can return `connecting` before
`get_session` reports `remoteControlActive: true`. Record whether the native read
names a bridge ID. Toggle the disposable target off and on in Desktop, record the
bridge IDs before and after each transition, and check the new link against the
one Desktop exposes before treating any record field as authoritative.

For a capacity measurement, repeat the activation with other disposable targets
and count simultaneous active local sessions from native `list_sessions` results.
Count active sessions separately from Desktop-owned processes and retained bridge
IDs. Record the highest verified simultaneous count and whether activation at the
boundary was refused. Archive the probe sessions in Desktop when finished.

This slice captures the native transcript shapes in
`packages/daemon/tests/fixtures/claude-remote-control-native/`. The switch turns
started in the Desktop UI and are identified by their input row. The read turns
use the relay delivery receipt. The captures redact identifiers and paths and
omit non-native tool calls and assistant prose.

Use the [isolated quit replay](claude-desktop-wake-recovery.md) to check the
existing HyperNeo behavior at the operation boundary.

## Exercise the receipt reader before wiring it into Open

Run the production probe through an isolated inbox with captured Desktop tool
rows. This checks receipt delivery, a tool result written after the input, and
a late result from another request. It also checks the switch and retry outcomes.

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory packages/daemon/scripts/verify-claude-remote-control.ts
```

Expect two read requests with different text, because Claude drops a message that
repeats the sender's previous one, an on result for a matching tool call, unavailable
for the mismatched late result, and accepted and refused switch results.
The owner-side ensure shares a concurrent request, then checks the same
Desktop process again on the next request. Its inbox replay includes a queued
copy and a peer input with Desktop's own UUID. The native result must bind to
the receipt through the peer message ID and return the bridge link. One read
arrives while the helper is mid-turn, as a `queued_command` attachment carrying
the peer message ID; it must still bind and read off. When the
native read says off despite the retained bridge ID, expect one switch, a follow-up native read,
and the newly appended bridge URL through the attached `work.remoteControl`
route. `work.status` starts with unknown state and reports on after the ensure.
Status and work delivery never expose a bridge URL in the prepared adapter.
The proof creates no Desktop sessions or provider turns. Local and attached
workers report the reason and stay eligible for retry when an outside turn or
a full Desktop prevents activation. Expect zero helper requests while blocked,
then one wake and one read. If an eligible worker can be archived to free a
slot, expect one archive request before a delayed confirmation keeps the retry
pending. Remote Control is never turned off.

The last part follows a worker whose own Desktop process is running and records
a link. Expect that link with zero helper requests. With the link removed from
the record, with no record, and after the process has exited while it is still
listed, expect one helper request each and no link.

## Follow when the live helper compacted

Run the isolated daemon with a synthetic Desktop at its process cap.

```bash
TMPDIR=/private/tmp VERIFY_PROOF_PREFIX=r- bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/claude-desktop-compacted-helper.ts
```

First follow a running worker at capacity. The helper sees a hook correction
and then an Auto Mode denial from the native switch tool. Expect a refusal
that names Auto Mode, explains the permission and manual Desktop options,
withholds the retained link, and sends one switch request with no follow-up read.

Follow a stopped worker at capacity. The live helper completes the full brief
before it archives a released worker, wakes the target, and confirms the link.
Free one synthetic slot and follow another stopped worker. The worker takes
that slot, and the helper stays live. At capacity, pin the live helper with
Remote Control before any replacement attempt and Follow a new stopped
worker while the only finished worker has Remote Control on. Expect an answer
that names this worker and no helper request. Give that worker a link Desktop
started by itself and Follow again. Expect zero replacement attempts, one
released worker archived, and a confirmed link. The helper and the worker with
human input keep Remote Control on, and no off request is ever sent.

Free a slot and follow a running worker while Desktop imports the replacement
but leaves it stopped. The same Follow call completes through the live
helper. Follow again during cooldown with a thinking row and an `Understood.`
text row, both marked `end_turn`. Expect five Follow links, six completed
briefs, two archives, one stopped replacement import, and one Auto Mode refusal.
Expect exit code zero. The fixture simulates native Desktop.
A real phone connection requires a separate live check.

## Exercise the checked Open action in Chromium

Run the bundled production helper behind a standalone Open button. Set
`NODE_PATH` for Playwright and `VERIFY_BROWSER` for the installed Chromium
when needed. This proof needs neither a daemon nor a provider.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/claude-remote-control-open.ts
```

While the follow request is pending, the first trusted click reserves one
blank tab with no opener. Releasing a confirmed link navigates that same tab.
An off reply carrying a stale URL closes the reserved tab without navigating.
A blocked popup preserves the confirmed on state and reports that no tab opened.
A simulated native bridge gets one handoff after the check and opens no
popup. The proof intercepts the synthetic bridge URL inside Chromium and
records the results in `open.json`. The same journey mounts the production
publication control with synthetic operation replies. The first click checks
and opens a confirmed link. A second click with a retained stale source still
checks, closes the reserved tab on `connecting`, and never follows the stale URL.
The matter card has one opener when its todo already opens the focused worker.
A todo for the same session ID on a different daemon keeps both openers. A todo
without a link still leaves the focused worker's checked opener available.
