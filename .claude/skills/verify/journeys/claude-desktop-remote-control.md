# Remote Control turns on for a daemon-run Claude Desktop worker

Claude Desktop's `set_remote_control` works only for a session whose process
Desktop runs itself. HyperNeo runs worker turns headless (`entrypoint: sdk-cli`
in the transcript), so the driver first has `desktop-wake` start an idle worker
in Desktop with a no-op message, then asks `neo-helper`.

Unit proof (CI runner):

```bash
cd packages/daemon && NODE_ENV=test node_modules/.bin/vitest run \
  tests/unit/1-core/drivers/claude-remote-control.test.ts
```

Real Desktop proof, from Neo (needs `work.send`, which workers cannot call):

1. Make a throwaway worker that Desktop does not run: `claude -p --session-id <uuid>
   -n rc-probe --model haiku --max-turns 1 --tools '' -- "Reply only: ok"` in a
   scratch folder, then `claude --desktop --resume <uuid>` there. Its record appears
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

## Helpers prepared with an outdated brief

The driver reuses `desktop-wake` and `neo-helper` only when the first message of
their transcript is the current brief; otherwise it prepares a fresh helper. A
read-only check lists which of this Mac's helpers the driver would keep or
replace, without opening or messaging any session:

```bash
bun .claude/skills/verify/claude-desktop-helper-brief.ts [sessionsDir] [projectsDir]
```

Expect one line per unarchived helper and a final `helpers=N outdated=M` count.

## Desktop process cap

Desktop runs at most `max(6, floor(RAM / 3 GiB))` sessions and pauses only an
idle one without Remote Control to make room. The Remote Control, archive and
unarchive pipelines check this before opening a helper and report a blocker
instead. A read-only check runs that gate against this Mac's real sessions
without opening or messaging any of them:

```bash
bun .claude/skills/verify/claude-desktop-capacity.ts [sessionsDir]
```

Expect `cap=… desktopRunning=… helperSlotsNeeded=…`, then `admitted` when a
live `neo-helper` exists or a slot is free, else `blocked:` with the reason.
Pass an empty folder as `sessionsDir` to see the result when no helper exists.
