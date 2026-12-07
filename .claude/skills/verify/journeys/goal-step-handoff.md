# A worker's goal step handoff reaches the next round

Follow SKILL.md for runtime, resource checks and isolation. Build web for the
checked-out head. Set `NODE_PATH` and `VERIFY_BROWSER` as in the web journeys, then run:

```bash
VERIFY_KEEP_RUN=1 VERIFY_MOCK_PORT=8718 bash .claude/skills/verify/with-run.sh \
  bash .claude/skills/verify/goal-round-start.sh 9718 goal-step-handoff.ts
```

The helper opens a goal linked to a historical ask in the isolated daemon. The
scripted planner submits an invoice step through MCP. The daemon's todo sink
starts a worker, which reads the brief and files the receipt with
`goal.step.handoff` through its own MCP session.

The public readers must show the todo done with the filed evidence and the
settled step carrying the same handoff after the ordinary one-minute todo check.
The daemon must then start round 2
automatically and deliver a brief that includes the handoff and its event
sequence. The scripted planner cites that sequence in a `met` reading.
The goal must wait for a yes/no card showing the round's reading. A direct
answer returns `card_only`, and both quoted chat replies leave it open. The paired browser clicks
Confirm from the Goals tab and saves `goal-confirm.png`. Without `VERIFY_BROWSER`
the helper exercises the same card-answer RPC and skips browser evidence. Round 3 must cite the button answer and the handoff before
the goal reads back completed.

Inspect `evidence/goal-step-handoff.json` for the goal state, todo, second-round
prompt, card replies, and final reading. Use the [goal sink journey](goal-sink.md) for failed starts and removal.
