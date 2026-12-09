# Human Mark done and card-local failures

Build `packages/web` with `bun run build`. Use fresh synthetic HOME/data only;
no provider, model, real GitHub, credential files or port 8399. This helper owns
an ephemeral daemon and static-web listener and closes both in finally.

With Node and Playwright installed, use the shared proof wrapper from the worktree root:

```sh
TMPDIR=/private/tmp NODE_PATH="$NODE_PATH" VERIFY_BROWSER="$VERIFY_BROWSER" \
  bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/mark-done-settle.ts verify
```

`NODE_PATH` points to the installed Playwright package. `VERIFY_BROWSER` may name
an installed Chrome executable; it always runs headless, with a fresh profile.
No desktop GUI is driven. The wrapper retains evidence and removes the synthetic
data after the owned listeners stop.

The browser first redeems a synthetic pairing code against the owned listener.
The HTTP wrapper awaits the daemon request guard. The real `/neo` Mark done menu
refuses an unfinished ask. Its card stays open and lists the steps that block
settlement in the user's language. A legacy removal without a reason still
blocks settlement, so the refusal names that step too. Inspect `legacy-removed-*.png`
in both languages. A separately seeded completed ask verifies that Mark done
settles the ask. Its actions menu then retains Copy link and Reply, with no Mark done or Drop.
A separate synthetic unavailable worker makes stop fail: its ask stays
open, the error appears inside that card, and Mark done remains retryable.
Inspect `unfinished-*.png` in English and Simplified Chinese, light and dark,
at desktop width, plus the English mobile screenshot. Inspect `marked-done.png`
and `card-error-*.png` for the existing desktop and mobile checks.
`browser.json` records the visible errors and retries;
`observed.json` records persisted ask states and cleanup. The card's progress badge
is derived from its todos; it is not the ask's settled status. Component contracts
also cover transport rejection/non-Error failures and clearing errors on retry.
Agent settlement also refuses done with unfinished todos. The ask-bookkeeping-actions journey proves the MCP and public-reader payloads. Native iOS is outside this slice.

Never restart or modify the live daemon for this journey.
