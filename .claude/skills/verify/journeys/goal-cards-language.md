# Goal cards in the human's language

The daemon opens a card when a goal round ends without a decision, when a step
could not be arranged, and when a goal looks finished. Its own sentences read in
the human's language. Words the goal session wrote stay as they are.

Build web for the checked-out head. Set `NODE_PATH` and `VERIFY_BROWSER` as in
the web journeys, then run:

```bash
VERIFY_KEEP_RUN=1 VERIFY_MOCK_PORT=8733 bash .claude/skills/verify/with-run.sh \
  bash .claude/skills/verify/goal-round-start.sh 9733 goal-cards-language.ts
```

Five goals run against the scripted model: one round that decides nothing, the
same with its card's kind and values removed as if stored by an older daemon, a
step with no open ask, a step whose ask is already closed, and a finished goal
waiting for confirmation. The helper reads each card in English and Chinese at
desktop and phone widths and presses the Chinese confirm button. Then it answers
the other cards over RPC and checks that every answer reached its goal and that
the confirmed goal completed.

Look at `evidence/goal-cards-*.png`. The older card stays in English. The
closed-ask card gives a plain reason in the human's language; the recorded
English reason stays in the stored text. A seeded matter proposal shows its
source plan line in the same language. Without
`VERIFY_BROWSER` the helper answers the confirm card over RPC and takes no
screenshots.
