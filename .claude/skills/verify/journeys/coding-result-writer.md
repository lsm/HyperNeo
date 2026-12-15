# Submit review and QA results with a large assignment history

Use a new evidence directory on an isolated test host.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/coding-assignment-results.ts
```

The daemon starts with 100,000 synthetic historical facts. During the first seven
WebSocket and MCP submissions, record latency and require zero assignment queries
on the main connection. The assigned review and QA results must survive restart.
Mismatched workers, actors, contracts and heads must be rejected. An earlier failure
cannot be erased by a later pass, and the todo stays in progress.
