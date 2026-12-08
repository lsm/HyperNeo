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

Keep the proof log, JSON receipt and wrapper exit status. The receipt must show
the isolated listener closed after cleanup.
