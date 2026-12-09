# Remote Control turns on for a daemon-run Claude Desktop worker

Claude Desktop turns Remote Control on only for a session whose process
Desktop owns. HyperNeo runs worker turns headless, so the daemon asks its
Claude Desktop helper to start a stopped worker in Desktop with a no-op
message before asking the same helper to enable Remote Control.

Run the [isolated daemon journey](claude-desktop-wake-recovery.md) for the
operation and replacement checks. The driver refuses a target still running
a headless turn. A real phone connection needs a separate live check.

## The current helper is reused or replaced

The daemon prefers a live, unarchived helper with the current brief. It skips
helpers pinned by Remote Control and compacted or failed helpers. A replacement
starts under a distinct relay name and retires the old helper once it can receive
requests. For wake, the daemon checks its Desktop process estimate before
opening a helper. Archive and reopen let Desktop try the helper open directly and report a
refusal if it cannot start. Read-only selection check:

```bash
bun .claude/skills/verify/claude-desktop-helper-pick.ts [sessionsDir]
```

Expect `action=reuse-live`, `reopen` for an eligible stopped helper, or `create`.
The `retire` field lists compacted current helpers.

## Opening a worker turns Remote Control on

A new linked publication or source card requests activation in the background.
The [link warmup journey](claude-desktop-link-warmup.md) checks that both writes
finish before activation. A source read shows the last state without a bridge URL.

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

## Existing Remote Control links stay on

An idle worker keeps its Remote Control link. If Desktop refuses to archive a
worker with an active Remote Control client, the helper reports the archive
result and the daemon returns `not_delivered` when Desktop leaves it open.
The [wake recovery journey](claude-desktop-wake-recovery.md) checks that the
archive refusal leaves Remote Control on without an off request.

## Remote Control frees a Desktop slot first

`claude-remote-control-ensure` plans a slot before it wakes a target Desktop
does not run. Desktop runs at most `max(6, floor(RAM / 3 GiB))` sessions and
only pauses idle ones without Remote Control. When every slot is held, the
plan archives a released HyperNeo worker if one is eligible. Otherwise the
request reports why no slot is free and existing links stay on.
Sessions the human named, opened or started
are never picked. Read-only plan against this Mac (DB opened read-only; the
optional third argument lowers the cap to see the refusal):

```bash
bun .claude/skills/verify/claude-desktop-slot-plan.ts \
  "$HOME/Library/Application Support/Claude/claude-code-sessions" <daemon.db> [cap]
```

Expect `plan=room`, `plan=free` with its archive actions, or
`plan=blocked` with the holders. The unit proof is `when Claude Desktop has no
free slot` in `tests/unit/1-core/drivers/claude-remote-control.test.ts`.

## Remote Control on is confirmed, not assumed

`claude-remote-control-ensure` checks the receipt-bound native read, asks the
helper to enable Remote Control once if off, and checks again after five and
twenty seconds if necessary. It returns the current bridge URL only with a
confirmed `on` result. Linked sessions blocked by capacity or a turn outside
Desktop retry while still linked. Requests blocked by the helper's approval
resume automatically when the helper returns to idle.
