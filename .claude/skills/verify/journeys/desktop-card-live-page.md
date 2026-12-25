# Approve one of several identical buttons on a page that keeps changing

Use the isolated daemon and synthetic Desktop host with a short temporary path.

```sh
VERIFY_PROOF_PREFIX=p bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/worker-action-input.ts --stale-click
```

The fake page is a table with one DELETE button per row, each listed under its
row and again under its column. Every read moves the page revision and a
countdown.

Ask for approval of the second row's button. Expect the card open after five
sweep reads. Approve it: expect one click with the token and revision of the last
read, on the second row, and the outcome recorded as done.

Ask again and remove that row. Expect the card retired and no input. Expect the
same when the row left behind reads exactly like the removed one.

The run must end with all three `PASS live page` lines. On `dev` from before this
change the first card is retired on its first read.

For the host's own check before the click, run
[the approved card proof](desktop-approved-card.md).
