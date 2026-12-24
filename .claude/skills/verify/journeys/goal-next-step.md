# A finished goal step starts a fresh session that picks the next one

Use the isolation and pinned Bun in [Verify HyperNeo](../SKILL.md).

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/goal-next-step.ts
```

The helper opens two goals (matters with `doneWhen`) whose only todo is done, then
runs the five-minute sweep. Check the wrapper exit code and `goal-next-step.json`:
both goals get their own `neo:goal:` session at the same time, each brief names
only its goal and carries the result of its finished step, and Neo's chat gets nothing. The sessions have Neo's tools, can add
a todo, make it wait and ask the human, and close when their turn ends. Nothing starts while a
todo or card is open. Answering the card starts the next session, and a restart
closes one that was left open.

A new goal with no steps, and one whose only step was cancelled, start their session
at the next sweep too.

Turns are simulated by status events; no model runs.
