# Design sign-off review line

The design sign-off card states, after its one sentence, what the daemon read
at the checked head: the review bot verdict with the engine its review names,
any cross-model review with its verdict (or that none exists on this head),
and the required checks.

```bash
PATH=<dir holding Bun 1.5.0>:$PATH VERIFY_MOCK_PORT=<free port> \
  NODE_PATH=<playwright modules> VERIFY_BROWSER=<Chromium executable> \
  .claude/skills/verify/with-run.sh .claude/skills/verify/plan-signoff-review.sh \
  <free port> /absolute/fresh/evidence-directory after
```

The seed drafts the card through `planNeoSignoffCard` with the coding pack's
`codingSignoffReview` line and opens it through `openDaemonCard`. The browser
reads it in English and Chinese at desktop and phone widths and saves
`plan-signoff-after-*.png`. Pass `before` on a checkout without the line to
take the comparison screenshots; it asserts the line is absent.

The real pipeline from GitHub facts to the card runs in the
[plan sign-off journey](one-card-plan-signoff.md); its card must still fit in
400 characters.

When the review or checks change on the same head, the open card retires. A
fresh card with the new line and its preview opens once the head is ready. The
journey requests changes, checks that no card is open, approves again with a
named engine, and signs the new card. Unchanged facts keep the same card.
