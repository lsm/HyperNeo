# A todo waits for its worker's folder to be clean

Use the shared metadata-only setup from SKILL.md with the owned-daemon helper:

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/worker-folder-done-gate.ts verify
```

The helper boots an isolated daemon with its job processor running and a local
mock model, then starts real HyperNeo workers through `work.start` on a synthetic
repository.

- `checked`: its check passes while the worker's checkout has an edited, an
  untracked and an ignored file. The todo is blocked by `worktree` with all three
  listed, the worker gets one message, and the todo finishes on a later sweep once
  the files are gone.
- `closed`: `neo.todo.done` on a todo without a check blocks the same way, keeps the
  given evidence and finishes after the cleanup. Its worker is recorded as the one doing
  the todo, as a runner start does, and is not asked what remains.
- `shared`: a worker in a plain folder the daemon did not create finishes although
  the folder holds a human file, which stays.
- `earlier`: a worker recorded without a checkout, as before this rule, finishes.

Observe `worker-folder-done-gate.json` and the `PASS` line. Not driven here: a remote
daemon's read (`worker-folder-status.test.ts`) and the checkout the Desktop and
Copilot adapters record (their start tests).

## The checkout column reaches a database that already ran 582

Build the binary as in `compiled-worker-startup.md`, then run:

```bash
bash .claude/skills/verify/compiled-migration-582-584.sh \
  dist/bin/hyperneod-darwin-arm64 /absolute/fresh/run-directory
```

It starts the compiled daemon on a fresh database, removes the 584 marker and its
column to get the database a daemon at 582 leaves behind, and starts it twice more.
The first upgraded start adds both again, the 582 index stays, and the restart
changes nothing.
