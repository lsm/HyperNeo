# Hourly worker worktree cleanup

The sweep archives eligible finished workers and keeps their legacy checkouts.
The [exclusive workspace journey](exclusive-worker-workspace.md) exercises
reclaiming a released exclusive checkout through the same sweep. Worker and todo evidence
live separately under `work/evidence`; fresh evidence stays here, and its
age/reference cleanup is covered by `work-cleanup-evidence.md`.

Use the isolated metadata-only setup in `../SKILL.md` with pinned Bun:

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/work-cleanup-sweep.ts
```

The helper creates an isolated daemon and a synthetic Git repository with a local
bare origin. It stops background jobs, creates archived clean and unsaved sessions
and an active session, and calls `work.cleanup.sweep` over the real owner RPC.
An archived session without a worker-start marker keeps its worktree. A finished
todo's quiet worker is archived and fenced, and its legacy checkout remains. A
finished worker with newer human input remains active through both the owner RPC
and the hourly sweep, even after todo release records that it was kept. Unmarked,
unsaved, active and ownerless folders also stay. Folders under the old data-root
locations (`worktrees`, `projects`, `claude-worktrees`, `work/builds`, `work/scratch`)
stay untouched and never appear in the receipt. Human Codex and Claude paths stay private. The receipt records only their worker work keys under `shared_without_worker`. The attention
entry records a cleanup digest, and a second sweep is safe.
It then runs the registered cleanup job and observes exactly one pending next
run, scheduled an hour later. The hourly job queues a digest only if it removes
folders. The helper verifies that two manual sweeps and one low-disk sweep queue
their digests, while an hourly sweep with no removals queues none. A direct
operation call also checks that an unauthorized caller cannot release the
worktree. Fresh worker and todo evidence files keep their exact contents through
both RPC calls and the jobs.

`work-cleanup-sweep.json` records both RPC receipts, the delivered digest and
the next run's scheduled time.
A deliberately invalid listing root appears under `kept.error` while the sweep and scheduled job complete.
Focused tests cover owner selection, scoped refreshes, bounded status concurrency,
rebinding, the release fence and archive refusals preserved in the digest.
The runtime fixture uses the same root helpers as the adapters, a custom database
directory and a synthetic startup home that differs from CODEX_HOME. It matches
owned folders under all six root kinds. Session paths come directly from the DB;
confirmed removal receipts exclude released refs. Saved-work checks belong to the
archive path's worktree cleanup, not the sweep; the first pass inspects at most four
folders at a time. Each fresh read re-resolves worker locations and also counts
unarchived sessions working directly in the folder.
This proof checks the queued run time without waiting for an hour to elapse.
It does not exercise native Desktop clients.

Run the focused contracts under Node 24 and Vitest, matching CI, with pinned Bun
on PATH for the isolated fixture children. A Bun-only parent run does not verify
the Node/Vitest wrapper. From `packages/daemon`:

```bash
node node_modules/vitest/vitest.mjs run tests/unit/1-core/work-cleanup
```
