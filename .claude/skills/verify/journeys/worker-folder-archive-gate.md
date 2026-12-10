# Archiving refuses a worker whose folder still has files

Use the shared metadata-only setup from SKILL.md with the owned-daemon helper:

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/worker-folder-archive-gate.ts verify
```

The helper boots an isolated daemon with its job processor running and a local
mock model, then starts real HyperNeo workers through `work.start` on a synthetic
repository with its own local remote.

- `direct`: the worker's checkout has an edited, an untracked and an ignored file.
  `neo.session.archive` refuses the human and Neo with `worker_folder_dirty` and the
  three paths. After its todo is removed, the release asks the worker once and wakes
  Neo once, retries stay quiet, and the worker is archived once the files are gone.
- `shared`: a worker in a plain folder the daemon did not create is archived although
  the folder holds a human file, which stays.
- `own`: a worker archived through `session.archive` with a draft left. Neo is told,
  the worker is not asked, and `work.cleanup.sweep` lists the folder with the draft.

Observe `worker-folder-archive-gate.json` and the `PASS` line. Not driven here: a
remote daemon's read (`worker-folder-status.test.ts`) and the Desktop and Copilot
adapters, which share the same admission (`neo-session-archive.test.ts`).
