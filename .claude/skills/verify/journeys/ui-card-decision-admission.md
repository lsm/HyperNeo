# Decisions on matters with linked PRs

Run the isolated daemon proof with a fresh evidence directory:

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory .claude/skills/verify/question-retire-when.ts verify --ui-card-admission
```

The fixture gives a todo a PR whose stubbed metadata includes a changed view.
Through the question RPC, verify that seven review requests leave no cards
without screenshots. They identify the UI through changed PR files, the
request, or the supporting document. The requests cover polite lead-ins,
imperatives after a comma, and full-width punctuation. A decision about when to
request a review must open and accept an answer with the same PR in its
context. Add a screenshot link to the PR body and verify the linked review
opens. Retain the receipts and wrapper exit status.
