# Check an open desktop approval while the page changes

Use the isolated daemon and synthetic Desktop host with a short temporary path.

```sh
VERIFY_PROOF_PREFIX=p bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/worker-action-input.ts --stale-click
```

Open a delete card, then change a line of text outside the button's section.
Refuse two of the sweep's reads as busy and failed. Expect the card to stay open.

Then change the page path the host reports for the target, with the same
title and button. Expect the card retired with "page changed, the worker will
ask again", no replacement card, no open card for the todo, no desktop wait
notice and no input after a later Approve.

Open one more card and leave the page alone. Expect it open after two sweeps.
Then set its creation time back ten minutes. Expect it retired with "approval
expired after 10 minutes, the worker will ask again".

Run the same proof on `dev` from before this change: the unrelated text step
fails, because the old sweep replaced the card.
