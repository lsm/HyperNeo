# A goal round runs in its own session and ends when the session goes idle

Follow SKILL.md for runtime, resource checks and isolation, after building web
for the checked-out head. Run:

```bash
VERIFY_MOCK_PORT=8713 bash .claude/skills/verify/with-run.sh \
  bash .claude/skills/verify/goal-round-start.sh 9713
```

The runner launches an isolated daemon with `goal-round-script-api.ts`, a
scripted model, registers the dev-proxy provider, and runs
`goal-round-start.ts`. The scripted model loads the operations door with
ToolSearch and acts as the round session through the real MCP door.

Root Neo creates two goals with a planner and Neo's todo sink over RPC:

- "Ten paying users": `goal.round.start` creates one session whose id is the
  round id, with the planner's provider, model and thinking level. Its first
  message is `goals/round.md` with the round id and the brief. The model calls
  `goal.round.ask` as `goal_round`, then ends its turn. On idle the round
  closes with outcome `ask` and its session is archived. No second round starts
  while the question is unanswered.
- "Undecided goal": the model ends its turn without an action. The round
  closes with outcome `none`, "Round 1 ended without a decision." is written
  to `goal_questions`, and the session is archived.

Every question has a `goal.needs.human` job. The retried start, the start
that keeps failing and the round whose prompt dead-letters are covered by
`goal-round-start.test.ts`, not this journey.

Evidence: `evidence/goal-round-start.json`. Set `VERIFY_KEEP_RUN=1` to keep it.
