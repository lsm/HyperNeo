# Open a waiting Claude Code session from its card

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence \
  .claude/skills/verify/claude-code-open-link.ts
```

A fake `claude` reports a session waiting on a permission prompt, and its
registration carries a Remote Control id. `work.status` must return the
`https://claude.ai/code/…` link, which is what a card's Open button uses.
Evidence is `observed.json` and `proof.log`.

A second fake session is a `claude --bg` job without Remote Control. Its card
has no link; it carries the job id, and the web card copies
`claude attach <job>` (`attach.png`).

The proof also asks the card through `neo.question.ask` and checks that its
source session carries the link. To save the card as `card.png`, build the web
bundle and set `NODE_PATH` to Playwright and `VERIFY_BROWSER` to a Chromium.
