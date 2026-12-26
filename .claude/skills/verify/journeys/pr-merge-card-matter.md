# PR merge approval scope and discard

Use the pinned Bun and the isolation described in [Verify](../SKILL.md). Build
the current web tree with `cd packages/web && bun run build`. From the worktree
root, run this with a fresh absolute evidence directory:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/question-retire-when.ts --merge-card --web
```

The helper starts an isolated daemon on a free port, seeds a protected legacy
card with a Simplified Chinese merge option on a foreign matter with no linked
todo or tracking receipt. The public card projection
provides the discard action, and the human answer operation refuses a legacy
card without a bound head. Neo's normal retirement and attempted discard both
refuse. A paired browser shows the localized Cancel card action on the legacy card. A second protected
card also offers Cancel card and retires without an answer. Ordinary
choices with headless or linked PR retirement conditions still accept answers
when the PR has no hold. With human-merge on a later label page, the operation
refuses ordinary choices without nonApprovalPurpose and rejects merge wording
in a QA question, document or option. Include an ask linked only by its
matter and a phone check that asks to proceed with merging. Phone QA still works with unreadable
labels and its answer records no merge consent.
A historical protected card linked to a todo also offers removal. The browser
cancels removal in English, then confirms it in Simplified Chinese. The open card disappears. The public question reader shows the human
discard reason and no answer. Exactly one notice that the human declined to answer is queued. The
production merge decision still returns `needs_human_signoff` for the synthetic
`human-merge` label and saved policy.

Before any tracking receipt exists, a reissue reports that Neo must add the
PR URL to the correct coding todo and wait for the current head to be recorded.
The journey then seeds a receipt to exercise scope, without claiming to verify
the external tracking refresh.

Two new requests pass a foreign ask with either an absent or foreign todo.
Both receipts point to the tracked matter and todo. Requests with a missing,
wrong or stale head, or with competing matters at the same head, refuse. A
localized choice that declares merge approval intent still needs the full head
SHA, and supplying a head does not substitute for declaring the intent.
A new request with no ask or todo reissues the approval on the owning matter.
After tracking observes a push, pressing Merge on the old card refuses and retires
it without a decision. A new card opens at the new head and the normal retirement
guard still protects it. A later head change retires that card on the sweep
without a button press. Only the decision on the exact current tracked head is
recorded. The merge gate still requires its saved human sign-off.

Keep `receipts.json`, `discard-dialog-*.png`, `proof.log` and `run-status.json`.
Omit `--web` for the same discard through authenticated human RPC with no
browser. The wrapper stops the daemon and removes its synthetic data. GitHub
and provider calls are isolated. The browser exercise covers desktop web.
