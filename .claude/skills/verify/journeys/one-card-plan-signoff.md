# Sign, merge and start a plan

Run the isolated daemon from the repo root, with a fresh evidence directory.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE/signoff" \
  .claude/skills/verify/coding-daemon-merge-sweep.ts plan-signoff
```

The daemon binds an ephemeral loopback port. The journey uses synthetic GitHub
responses, a controlled worker-start boundary, the real CLI breakdown report,
and the human answer RPC. It verifies one design-only card with no steps.
Changing scope retires it. A ready implementation plan drafts its steps and
starts a checker before merge. A passing report opens one card containing the
checked work. A chat answer is refused. Before signing, the daemon issues no
merge command and dispatches no implementation. After signing, mutations to
the plan are refused, the daemon merges the signed head, and the first step
starts while the dependent step waits. The plan completes even if a different
check replaces the one recorded on the card during merge.

The worker-start boundary still runs the real provider, model and effort gate,
so a start that names no line is refused. The breakdown worker and the first
signed step must both start on the ranked catalog line.

Keep the proof log, JSON receipt and wrapper exit status. The receipt must show
the isolated listener closed after cleanup.

Use `plan-breakdown-continue` instead of `plan-signoff` for a breakdown job
queued before jobs named a line: its start target has no provider, model or
effort and it is blocked on `identity_required`. The daemon must not queue a
second job for the same head. `neo.todo.continue` must start it on the ranked
line, and the rest of the sign-off flow then runs as above.

Run the two hold cases through the same helper by using `plan-premature-merge`
and `plan-withdrawn` instead of `plan-signoff`. A design that merges outside
the sign-off flow fails the plan, retires its card and starts no work. Withdrawing
a plan keeps the pull request held and emits one notice explaining the hold.

Use `plan-readiness` to check that concurrent and repeated reads share the same
GitHub facts and that a new ledger observation refreshes them. Use
`plan-legacy-upgrade` for a design that merged before sign-off was enabled. The
daemon starts the pending checker and lets the older sign-off path finish the plan.
