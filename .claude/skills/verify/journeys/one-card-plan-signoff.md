# Sign, merge and start a plan

Run the isolated daemon from the repo root, with a fresh evidence directory.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE/signoff" \
  .claude/skills/verify/coding-daemon-merge-sweep.ts plan-signoff
```

The daemon binds an ephemeral loopback port. The journey uses synthetic GitHub
responses, a controlled worker-start boundary, the real CLI breakdown report,
and the human answer RPC. It verifies one design-only card with no steps.
Remove retires it without consent. Two runner refreshes leave it retired with no replacement or merge. A ready implementation plan drafts its steps and
starts a checker before merge. A passing report opens one card with at most 400 characters,
even when one step title alone would overflow the prompt. Both steps appear
only in details. Read the registered Markdown through `artifact.file.read`
and compare every byte with the original. Check that the preview follows the
new head after the design changes. A chat answer is refused. Before signing, the daemon issues no
merge command and dispatches no implementation. After signing, mutations to
the plan are refused, the daemon merges the signed head, and the first step
starts while the dependent step waits. The plan completes even if a different
check replaces the one recorded on the card during merge.

Repeat with `incomplete-plan-files` or `missing-plan-blob` after `plan-signoff`
and a fresh evidence directory. The design-only card still offers Sign and
links to the checked head without a preview. The new head opens with its
complete Markdown attachment.

The worker-start boundary still runs the real provider, model and effort gate,
so a start that names no line is refused. The breakdown worker and the first
signed step must both start on the ranked catalog line.

Keep the proof log, JSON receipt and wrapper exit status. The receipt must show
the isolated listener closed after cleanup.

Use `plan-breakdown-restart` instead of `plan-signoff` to check that a refused
breakdown recovers. The worker-start boundary refuses the first ranked line, so
the breakdown job ends blocked after its automatic retries. Another refresh on
the same line must not start it again or queue a second job. Once a different
line ranks first, the next refresh must start the same job on that line with no
design push. The rest of the sign-off flow then runs as above.

Run the two hold cases through the same helper by using `plan-premature-merge`
and `plan-withdrawn` instead of `plan-signoff`. A design that merges outside
the sign-off flow fails the plan, retires its card and starts no work. Withdrawing
a plan keeps the pull request held and emits one notice explaining the hold.

Use `plan-readiness` to check that concurrent and repeated reads share the same
GitHub facts and that a new ledger observation refreshes them. Use
`plan-legacy-upgrade` for a design that merged before sign-off was enabled. The
daemon starts the pending checker and lets the older sign-off path finish the plan.
