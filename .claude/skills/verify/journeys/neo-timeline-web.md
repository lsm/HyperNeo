# Neo timeline in Web

Run from the worktree with the pinned Bun, a Chrome binary and Playwright on
`NODE_PATH`. Build the web tree for the checkout under test, copy its `dist`, and
build a second copy from the base checkout for the "before" run.

```sh
export NODE_PATH=<dir holding playwright> VERIFY_BROWSER=<chrome binary>
bash .claude/skills/verify/proof-run.sh "$EVIDENCE/before" .claude/skills/verify/neo-timeline-web.ts --phase before --dist "$BEFORE_DIST"
bash .claude/skills/verify/proof-run.sh "$EVIDENCE/after" .claude/skills/verify/neo-timeline-web.ts --phase after --dist "$AFTER_DIST"
```

The isolated daemon holds one conversation: 56 messages, 55 replies, a
quoted-card reply, 14 answered cards spread through the history and one open
card. A paired headless browser opens the public chat, loads every earlier page,
reloads, and saves `*-newest`, `*-earlier-once`, `*-all-top`, `*-all-middle`,
`*-all-bottom` and `*-reloaded` screenshots.

Pass: both phases exit 0 with the same entry counts. The after run sends only
timeline reads and `{"answers":false}` snapshot reads. The before run sends the
old ask and publication reads. The wrapper then times 200 timeline page reads on
the same fixture and requires p95 of 20 ms or less (informational on a laptop;
CI owns the gate in [timeline RPC](neo-timeline-rpc.md)). Compare the paired
screenshots; the chat column must match.

The fixture also holds one session wake and one session notice. A first
daemon start seeds them, then stops, because notices load only at startup. The
`notice` shot shows the "needs you" notice row in the chat. The `wake` shot
shows the wake under Recent runs in the Scheduled tab; wakes are not in the
chat column. Both must match between before and after. A running spinner can
differ by animation frame only.
