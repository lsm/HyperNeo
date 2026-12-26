# Matter and memory operation replies stay the same

Use it after restructuring `neo.matter.*` or `memory.*`. No model, provider or
external HTTP is needed. The helper starts a real daemon on a synthetic DB and
calls the operations through the MCP adapter, including refusals.

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/neo-matter-memory-replies.ts
```

Run it on the base and on the change. `replies.txt` has ids and times replaced,
so the two files must be identical.
