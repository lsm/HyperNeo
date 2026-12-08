# Shared Neo todo completion checks

Use the isolated metadata-only setup in the shared verify skill. The helper owns
an ephemeral daemon port, synthetic database and HOME, with no model or provider.
It closes its WebSocket and daemon in finally. No browser or visual layout proof
is needed for this check-reader slice.

```sh
bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/core-todo-checks.ts verify
```

The real WebSocket operation door adds todos while only life-admin is enabled.
Every completion sentence comes from the check. A missing file and missing
artifact leave the todo blocked by its check; creating the file or registering the artifact lets
the same completion door mark them done. The artifact branch seeds a historical
check as a compatibility control; new artifact checks are refused without adding
a row. New working-file evidence uses `core.evidence {path: absolute path}`.
Two synthetic cards answered through
the human RPC door prove that both no and yes satisfy the recorded-answer check.
For queued choice and text confirmations plus automatic successor dispatch,
run `human-confirmed-todos.md`; a human reply satisfies its decision card
without requiring a separate expected-answer parameter.

Historical todos exercise already-satisfied checks for a linked PR comment, the
exact running build from `system.build`, and an ancestor. A new todo expecting a
comment on the wrong PR or a diverged build stays blocked. The refusing GitHub
stub supplies synthetic comment metadata and commit comparisons without
querying GitHub or running a deployment script. Unit tests separately cover foreign
ask/artifact contexts, malformed checks, regular files and pure judgement replay.
The helper saves RPC receipts, final state and stub calls. The wrapper saves
evidence outside the disposable run and removes its data after cleanup.

The synthetic data directory also contains a file pack named core. Startup must
warn that the ID is reserved instead of silently discarding its instructions.
The baseline fails on the missing warning; core check RPCs must still work after
the loader refuses that colliding file pack.

New evidence checks require an explicit visible path. Repository todos refuse evidence;
new data-directory paths are refused. The helper seeds a legacy hidden-path check,
keeps it on edit, refuses changes, and completes it when its file exists.
