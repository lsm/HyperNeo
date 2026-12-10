# Merge sign-off card

The daemon opens a one-button card when a pull request waits only on human
sign-off. It reads in the human's language, and pressing the button lets the
daemon merge that exact head.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/coding-daemon-merge-sweep.ts merge-signoff
```

The real sweep opens the card and merges nothing. The snapshot lists it with
`question.mergeSignoffReviewed` and `question.mergePress`. Answering over RPC
records `Merge` by button, and the next sweep runs exactly one squash pinned to
the signed head. Add `stored-before` for a card stored without its values: it
keeps its English text and still merges once.

For the browser, build web, launch a fresh run and then:

```bash
NODE_PATH=<playwright modules> VERIFY_BROWSER=<Chromium executable> \
  node .claude/skills/verify/merge-signoff-card-web.mjs <port> "$RUN"
```

It seeds one card through the production writer, reads it in English and Chinese
at desktop and phone widths, and presses the Chinese button. The stored answer
must still be `Merge`. Look at `evidence/merge-signoff-*.png`.
