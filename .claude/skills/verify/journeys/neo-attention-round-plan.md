# An attention round plans one message (Build)

Use shared isolation and cleanup in [Verify HyperNeo](../SKILL.md).

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-attention-round-plan.ts
```

This listener-free helper supplies synthetic held rows, scanned state and told
history to the production planner. In `neo-attention-round-plan.json`, inspect
the single rendered message in P1 through P4 order. Two questions about the
release have separate bullets. The covered question is consumed without being
shown. The release escalation stays pending, and the documentation repeat
reports its prior tell count and absolute start time. A reversed read produces
the same text and UUID. After a simulated commit, the round ten minutes later shows
the pending release escalation and consumes it once.

This slice has no round delivery caller. The helper observes the exact message
and commit inputs at the planner boundary. Run [the attention entry
journey](neo-attention-entry.md) to check the shared coverage rule through the
existing daemon delivery path.
