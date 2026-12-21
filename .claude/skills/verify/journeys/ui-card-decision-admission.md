# Decisions on matters with linked PRs

Run the isolated daemon proof with a fresh evidence directory:

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory .claude/skills/verify/question-retire-when.ts verify --ui-card-admission
```

The fixture gives a todo a PR whose stubbed metadata includes a changed view.
Through the question RPC, verify a review request without a screenshot is
refused and leaves no card. A timing decision with that same PR in its context
must open and accept an answer. Repeat the review request with a screenshot link in the PR body
and verify it opens. Retain the receipts and wrapper exit status.
