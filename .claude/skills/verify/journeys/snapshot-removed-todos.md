# Count decisions after a prerequisite is removed

Run on an isolated host with a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/todo-decision-cost.ts
```

Seed 5,000 matters and 20,000 todos, including 500 waiting steps and
4,500 unrelated removals. Only one step depends on a removed prerequisite.
Require that step from the database worker and a count of one in the
WebSocket snapshot. Both first and repeat reads must finish under 250 ms.
