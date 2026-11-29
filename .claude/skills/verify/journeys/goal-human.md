# A goal waiting on the human gets a Neo card and an answer moves it on

Follow SKILL.md for runtime, resource checks and isolation, after building web
for the checked-out head. Set `NODE_PATH` and `VERIFY_BROWSER` for Playwright as
the other web journeys do. Run:

```bash
VERIFY_MOCK_PORT=8741 bash .claude/skills/verify/with-run.sh \
  bash .claude/skills/verify/goal-human.sh 9741
```

The runner launches an isolated daemon with the scripted round model
(`goal-round-script-api.ts`), registers the dev-proxy provider, and runs three
phases:

- `goal-human.ts cards`: root Neo creates "Ten paying users" and "Undecided
  goal" with a planner and Neo's todo sink. Each round's question gets one open
  Neo reply card whose id is the question's id and whose text starts with the
  goal title. `goal.state.get` reports `human`, the question and round 1.
  `neo.question.answer` on the undecided goal's card stamps its goal question
  and starts round 2.
- `goal-human-web.mjs`: a paired browser opens `/neo`, the Goals tab, at 1280
  and 390 px. "Ten paying users" shows "Waiting for you", the question with
  "Waiting for your answer" and no answer box, and, expanded, "Round 1 · ask:
  Need the first city.". "Open the card" switches to the inbox and focuses the
  goal's Neo card. The browser answers "Berlin" with the card's own "Reply in
  chat", the only answer path, and the Goals tab then lists round 2.
- `goal-human.ts after-ui`: the goal question holds "Berlin", Neo's card is
  answered, round 2 starts, and its brief carries the human's answer.

Evidence: `evidence/goal-human.json`, `evidence/goal-human-web.json` and the
`goal-human-*.png` screenshots. Steps are not shown here because the scripted
model never hands one off; `NeoGoals.test.tsx` covers the step list.
