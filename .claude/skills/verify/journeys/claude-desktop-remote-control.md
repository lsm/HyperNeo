# Remote Control turns on for a daemon-run Claude Desktop worker

Claude Desktop's `set_remote_control` works only for a session whose process
Desktop runs itself. HyperNeo runs worker turns headless (`entrypoint: sdk-cli`
in the transcript), so the driver first has `desktop-wake` start an idle worker
in Desktop with a no-op message, then asks `neo-helper`.

Workers start with Remote Control off, because Desktop never pauses a session
with Remote Control on and each one would hold a process slot. The driver turns
it on only through the adapter's `remoteControl` verb. After a worker start,
`claude agents --json` lists the worker without a Desktop pid once its first
turn ends, and its Desktop record has no `bridgeSessionIds`.

Unit proof (CI runner):

```bash
cd packages/daemon && NODE_ENV=test node_modules/.bin/vitest run \
  tests/unit/1-core/drivers/claude-remote-control.test.ts
```

Real Desktop proof, from Neo (needs `work.send`, which workers cannot call):

1. Make a throwaway worker that Desktop does not run: `claude -p --session-id <uuid>
   -n rc-probe --model haiku --max-turns 1 --tools '' -- "Reply only: ok"` in a
   folder under the worker's Scratch path, so its todo release archives it
   (see `probe-sessions-archive-with-their-worker.md`), then `claude --desktop --resume <uuid>` there. Its record appears
   under Desktop's `claude-code-sessions`; `claude agents --json` shows no pid for it.
2. work.send `neo-helper`: turn on Remote Control for `local_<uuid>`. Expect
   "Remote Control requires an active session" in its reply. This is the bug.
3. work.send `desktop-wake` a request with JSON
   `{"session_id": "local_<uuid>", "message": "Reply only: ok"}`. Expect a
   `claude-desktop` entrypoint row in the target transcript and a pid owned by
   Desktop in `claude agents --json`.
4. Repeat step 2. Expect the target's Desktop record to gain `bridgeSessionIds`.
5. Clean up: ask `neo-helper` to turn Remote Control off and archive the target.

A target still running a headless turn must be refused without any helper
message; never send `desktop-wake` to it, since Desktop would start a second
process on the same transcript.

## A live helper is reused whatever its first message

The driver uses any live, unarchived `neo-helper` or `desktop-wake` as it is,
even if its first message is an older brief, and creates one only when none
exists. Each request message carries its full instruction, so an older brief
does not matter. At Desktop's process cap a new helper cannot open, so
replacing a live one would stall every archive. Read-only check of what the
driver would do on this Mac, without opening or messaging any session:

```bash
bun .claude/skills/verify/claude-desktop-helper-pick.ts [sessionsDir]
```

Expect `action=reuse-live` for each title with a live helper, `reopen` when
only stopped ones exist, and `create` only when there is none. The unit proof
is `prepared with an older brief is reused` in
`tests/unit/1-core/drivers/claude-remote-control.test.ts`.

## A compacted helper is replaced

A helper whose transcript holds a compaction summary no longer has its brief
word for word, and a summary can drop a job: one such `neo-helper` refused
every turn-on request as outside its scope. The driver skips any helper whose
transcript contains `"isCompactSummary":true`, opens or creates another, and
has it archive the compacted one. The pick script above lists such helpers as
`retire=`; `pick` never names one. The unit proof is `a neo-helper whose
conversation was compacted is replaced and archived`.

## Opening a worker turns Remote Control on

The publication Open button calls `neo.session.follow`. For work whose status
shows `remoteControl: false` it calls `work.remoteControl`, waits until status
shows it on and only then returns the link; otherwise it returns `ok: false`
with a `detail`, which the button shows as its title. An isolated run checks
both operations are registered and that missing sessions are refused without
any helper request:

```bash
.claude/skills/verify/session-follow.sh [port] [mockPort]
```

Expect `session_unavailable` for both sessions and both operation names listed.

## Idle workers lose Remote Control again

Every five minutes the daemon runs `claude-remote-control-idle-off`: a worker
HyperNeo started, idle in Desktop, with Remote Control on and no activity,
Desktop focus or Open for 30 minutes gets a `neo-helper` request to turn it
off, so Desktop can pause it. Sessions HyperNeo did not start and the helpers
are never touched. The sweep does not run under `NODE_ENV=test`; the unit
proof is the `idle for half an hour` and `just opened` cases in
`tests/unit/1-core/drivers/claude-remote-control.test.ts`.

## Remote Control frees a Desktop slot first

`claude-remote-control-request` plans a slot before it wakes a target Desktop
does not run. Desktop runs at most `max(6, floor(RAM / 3 GiB))` sessions and
only pauses idle ones without Remote Control. When every slot is held, the
plan archives a released HyperNeo worker, else turns Remote Control off on the
longest-idle HyperNeo worker not seen for ten minutes, else refuses and names
the sessions holding the slots. Sessions the human named, opened or started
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

`claude-remote-control-request` opens `neo-helper` before `desktop-wake` wakes
the target, so the toggle follows the wake at once. It then waits until the
target's Desktop record shows a Remote Control link. If the link does not
appear within about 30 seconds it wakes and asks once more, then returns
`not_delivered` naming the session, which reaches the caller (Neo's
`work.remoteControl` or the human's Open button). A real request needs the
human's Desktop, so the proof is the `opens neo-helper before desktop-wake` and
`asks again when Remote Control is still off` cases in
`tests/unit/1-core/drivers/claude-remote-control.test.ts`.
