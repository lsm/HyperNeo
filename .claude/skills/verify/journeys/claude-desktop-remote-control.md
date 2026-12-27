# Remote Control turns on for a daemon-run Claude Desktop worker

Claude Desktop turns Remote Control on only for a session whose process
Desktop owns. HyperNeo runs worker turns headless, so the daemon asks its
Claude Desktop helper to start a stopped worker in Desktop with a no-op
message before asking the same helper to enable Remote Control.

Run the [isolated daemon journey](claude-desktop-wake-recovery.md) for the
operation and replacement checks. The driver refuses a target still running
a headless turn. A real phone connection needs a separate live check.

## The current helper is reused or replaced

Run the [isolated helper selection check](claude-desktop-helper-pick.md) to
verify creation, reopening and live reuse. A compacted live helper can receive
the current brief again when no fresh helper is running, even at capacity.

## Opening a worker turns Remote Control on

A new linked publication or source card leaves Remote Control as it is, so a
finished worker nobody opened can be archived. The
[links stay off journey](claude-desktop-links-stay-off.md) checks this. A source
read shows the last state without a bridge URL.

Each Desktop Open click calls `neo.session.follow`, which checks the worker on
its owner daemon. A browser reserves one blank tab and opens the returned URL
in it when the check confirms `on`. Other states close the tab. The button
shows the reason when an activation attempt fails. An isolated run checks
both operations are registered and that missing sessions are refused without
any helper request:

```bash
.claude/skills/verify/session-follow.sh [port] [mockPort]
```

Expect `session_unavailable` for both sessions and both operation names listed.

## A worker with Remote Control on stays open

Desktop raises an approval card whenever something other than a person turns
off Remote Control that was turned on for a session. HyperNeo never does it.
The [wake recovery journey](claude-desktop-wake-recovery.md) exercises archive
through daemon RPC. While Remote Control is on, expect `remote_control_on` and
no helper request. Once a person turns it off, expect one `archive_session`.
A finished todo asks again every six hours and tells Neo once after a day.
A link Desktop started by itself does not block an archive.

## Remote Control frees a Desktop slot first

`claude-remote-control-ensure` plans a slot before it wakes a target Desktop
does not run. Desktop runs at most `max(6, floor(RAM / 3 GiB))` sessions and
only pauses idle ones without Remote Control. When every slot is held, the
plan uses the same live helper as archive. It archives an eligible released
worker before waking the requested worker. Sessions the human named, recently
opened, started, or wrote in are excluded. Finished workers with Remote Control
on are skipped. If too few others are left, the answer names them so the human
can close one.
The [isolated capacity journey](claude-desktop-remote-control-native.md#follow-when-the-live-helper-compacted)
checks this with a synthetic Desktop at its cap.

## Remote Control on is confirmed, not assumed

`claude-remote-control-ensure` checks the receipt-bound native read, asks the
helper to enable Remote Control once if off, and checks again after five and
twenty seconds if necessary. It returns the current bridge URL only with a
confirmed `on` result. Linked sessions blocked by capacity or a turn outside
Desktop retry while still linked. Requests blocked by the helper's approval
resume automatically when the helper returns to idle.
