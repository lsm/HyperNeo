# HyperNeo work discovery and session sync stay responsive

Run the following with the pinned Bun and a fresh evidence directory.

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-dir \
  .claude/skills/verify/hyperneo-adapter-scans.ts
```

The proof seeds open and archived HyperNeo sessions and a project association
in an isolated daemon. It invokes the public work.find RPC and waits for the
real adapter sync job to complete. The first session, place and project scan
on the main connection each incur a modeled 1.2-second wait.

Pass requires all fixture sessions to retain their visibility and project
association, sync to store all 24 sessions, zero main-connection scans and
timer lag below one second. Read adapter-scans.json and run-status.json.
