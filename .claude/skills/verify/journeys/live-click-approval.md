# Check a desktop approval while the page changes

Use the isolated daemon and synthetic Desktop host with a short temporary path.

```sh
VERIFY_PROOF_PREFIX=p bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/worker-action-input.ts --stale-click
```

Hold the desktop until the approval RPC returns. Expect an accepted answer with
the card ID in under nine seconds, no input and no early wake. Release the
desktop only after a shared delivery sweep returns. Check the final outcome
through the matter RPC.

Queue the read and the click separately. Each unchanged page should receive one
input while the card is valid. Queue a click with 800 milliseconds left and
check that the host receives the original expiry and no retry or input.
Change the text during a queued click and expect zero inputs.

Change a field while a card is open. Queue the first follow-up read and fail
the next verification. Expect no extra desktop wait notices and no reset of the
original creation time. Read the matter through RPC and check for
one replacement with the updated field and the original worker route. Age the
replacement by ten minutes and try Approve. The card should be retired with
“page changed, the worker will ask again” and the host should receive no input.
