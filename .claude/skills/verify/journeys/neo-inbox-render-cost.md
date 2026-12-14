# The inbox opens quickly with hundreds of cards

Follow SKILL.md for resources, build and cleanup. The helper starts an isolated
daemon with 200 synthetic cards, one live todo each (every fourth names a file),
pairs a headless Chrome with a synthetic code, opens Your work at 1024x1366 with
4x CPU throttling, and clicks the inbox's Working filter.

```sh
NODE_PATH=<playwright node_modules> VERIFY_BROWSER=<chrome binary> \
  bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/neo-inbox-perf.ts inbox-after
```

`<label>.json` holds `cardsAtOpen`, `openTaskMs` (main-thread time from the
click until the cards settle, including every card's details read) and
`perRefreshTaskMs` (20 `neo.changed` events 400 ms apart). `<label>.png` is the
open inbox. A label containing `-n<count>` seeds that many cards;
`-openprofile` records a CPU profile of the open.

Compare a base build against the change build with the same settings. Open
time that grows faster than the number of cards is a regression. The focused
contract is `NeoHumanQueue.rows.test.tsx`.
