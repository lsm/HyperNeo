# A finished todo archives the worker it started

Use the shared metadata-only setup from SKILL.md with the owned-daemon helper:

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/todo-finish-archives-worker.ts verify
```

The helper boots an isolated daemon with its job processor running. It seeds four
done todos on HyperNeo worker sessions: one the todo started with a generated
name, one Neo named (`dev-6`), one the human named (the todo's `named.session`),
and one whose folder is a Git
checkout with an uncommitted file. A fifth todo is `removed` without a finish
time, as `neo.todo.remove` leaves it. A sixth start request landed on an existing
session without a worker-start marker and with a dirty folder. A seventh finished
todo owns a worker whose folder is missing. The helper moves the pending driver
refresh job to now and waits for that job to run.

End state in `todo-release.json`: the generated-name worker, the Neo-named
worker, the removed todo's worker, the worker with unsaved work and the worker
whose folder is missing are `archived`. The draft remains and the missing folder
stays absent. The human-named worker stays `active`. The existing session also
stays active, has no release fence row, and its terminal fact records
`not_started_by_us`. One `core/released` fact exists for each archived worker. All
archived workers carry release and archive times and reasons in `work_started_sessions`, and with every
`unusable_at` mark cleared (as after an hour) none of them is in the free-worker list
the reuse path reads. No model,
provider or real data is used.

Run the pending notification proof with the same isolated setup:

```bash
EVIDENCE=/absolute/fresh/evidence-directory
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/todo-release-pending.ts verify && \
count=$(grep -c 'worker archive pending' "$EVIDENCE/proof.log") && \
printf 'pending warning count: %s\n' "$count" && test "$count" -eq 4
```

The helper advances a synthetic clock through repeated daemon refreshes and
checks that four finished todos on a worker whose worktree a running process holds
produce one Neo mailbox event after 24 hours,
with the todo, worker and reason. It also checks that a daemon-started worker
stays active without a release fact while a follow-up is live, and is archived
after the follow-up finishes. Retain `todo-release-pending.json` and `proof.log`.
The log must have one warning per todo for that pending reason across sweeps.
It then leaves an uncommitted draft in the worktree, stops the process, moves
the clock past the 7-day release window and checks that the still-pending worker
is released, the draft is still there, and Neo gets exactly one message naming
the folder and its uncommitted changes. All four todos of that worker must be released, so
the daemon stops archiving it. It also injects a synthetic database write
failure and checks that the next worker is settled in the same refresh.
