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

For an open card whose page changes, follow [the open card check](desktop-open-card-check.md).
