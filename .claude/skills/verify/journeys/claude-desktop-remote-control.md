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
opening a helper. Idle shutoff, archive, and reopen let Desktop try the helper
open directly and report a refusal if it cannot start. Read-only selection check:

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
shows `connecting` until a recheck can confirm the result. An isolated run checks
both operations are registered and that missing sessions are refused without
any helper request:

```bash
.claude/skills/verify/session-follow.sh [port] [mockPort]
```

Expect `session_unavailable` for both sessions and both operation names listed.

## Idle workers lose Remote Control again

Every five minutes the daemon runs `claude-remote-control-idle-off`: a worker
HyperNeo started, idle in Desktop, with Remote Control on and no activity,
Desktop focus or Open for 30 minutes gets a request from the Claude Desktop helper to turn it
off, so Desktop can pause it. Sessions HyperNeo did not start and the helpers
are never touched. A local Neo publication protects its linked worker for
60 minutes. An open source card protects it until the card closes or reaches
two hours. The [link protection journey](claude-desktop-link-protection.md)
invokes the sweep once on an isolated daemon. The timer stays off under
`NODE_ENV=test`. The unit proof is the `idle for half an hour` and `just opened` cases in
`tests/unit/1-core/drivers/claude-remote-control.test.ts`.

## Remote Control frees a Desktop slot first

`claude-remote-control-ensure` plans a slot before it wakes a target Desktop
does not run. Desktop runs at most `max(6, floor(RAM / 3 GiB))` sessions and
only pauses idle ones without Remote Control. When every slot is held, the
plan archives a released HyperNeo worker, else turns Remote Control off on the
longest-idle HyperNeo worker not seen for ten minutes, else returns `connecting`.
Sessions the human named, opened or started
are never picked. Read-only plan against this Mac (DB opened read-only; the
optional third argument lowers the cap to see the refusal):

```bash
bun .claude/skills/verify/claude-desktop-slot-plan.ts \
  "$HOME/Library/Application Support/Claude/claude-code-sessions" <daemon.db> [cap]
```

Expect `plan=room`, `plan=free` with its archive or Remote Control actions, or
`plan=blocked` with the holders. The unit proof is `when Claude Desktop has no
free slot` in `tests/unit/1-core/drivers/claude-remote-control.test.ts`.

## Remote Control on is confirmed, not assumed

`claude-remote-control-ensure` checks the receipt-bound native read, asks the
helper to enable Remote Control once if off, and checks again after five and
twenty seconds if necessary. It returns the current bridge URL only with a
confirmed `on` result. Linked sessions that stay `connecting` retry after one,
two, five and ten minutes, then every ten minutes while still linked.
