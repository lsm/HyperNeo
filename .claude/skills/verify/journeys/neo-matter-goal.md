# A new matter states its goal in the call that opens it

Follow SKILL.md isolation and pinned runtime setup, then use a fresh absolute
run directory.

```bash
bash .claude/skills/verify/resource-check.sh && \
  bash .claude/skills/verify/neo-matter-goal.sh /tmp/hyperneo-matter-goal-fresh
```

The daemon is isolated, with no provider. Human messages and the card answer go
through its authenticated WebSocket RPC. Neo's calls go through the invoke tool.

Expect three PASS lines: a call without goal is refused and a call with one opens
a goal; false opens an ordinary matter and joining refuses a new goal; an approved
proposal opens with its goal. `neo.matter.read` must return each done-when line.
For how the Goals view draws them, see [the goals tab](neo-goals-tab.md).

Keep `evidence/matter-goal.json` with the exit status.
