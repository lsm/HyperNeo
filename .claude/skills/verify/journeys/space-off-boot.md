# Space-off boot

Prove a daemon boots with Space off, the default, and on a fresh database creates no
Space table, including the two GitHub ones. Run from the worktree root with no daemon
or mock server needed:

```bash
RUN=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/hyperneo-space-off-XXXXXX")" && pwd -P)
env -i HOME="$RUN/home" PATH="$PATH" TMPDIR="$RUN" NODE_ENV=test \
  HYPERNEO_DATA_DIR="$RUN/data" bun scripts/bun-daemon-boot-probe.ts "$RUN"
```

`$RUN/evidence/bun-daemon-boot.json` must show `pass: true`, `spaceTables: 0`
and `noMissingTables: true`. The probe takes the Space tables to be
those a fresh database gains when `SPACE_SCHEMA` is registered, drives session, message and live-query reads, then
stops the daemon. `bun-daemon-boot-probe.test.ts` runs this in CI.

For a database that already has Space tables, run
`.claude/skills/verify/space-off-old-db.ts` through `proof-run.sh`, with
`VERIFY_BROWSER` and `NODE_PATH` for the web check. It creates a space with
`HYPERNEO_SPACE=on`, boots with the default, and requires every Space table's
schema and row count unchanged, no `space` extension, no `space.list` handler,
no Space entry on the web, and no error in the log. Then it turns Space back on
and finds the old rows. `toolDefaults` in the evidence shows who a tool switch
reaches: every space without its own veto with Space on, only the global default
and new sessions with Space off, and the spaces again once Space is back on. `sharedReadsOff` and
`sharedReadsOn` show what a user meets in message search, the daemon snapshot and a
workspace change: with Space off, a message of an archived task is found, no Space
kind is listed and an old Space session may use any folder; with Space on, the
message is hidden, the kinds are listed and an unregistered folder is refused.
Unset `HYPERNEO_SPACE` in that run's shell: `proof-run.sh`
defaults it to `on` for proofs that need Space, and this helper sets it itself.
