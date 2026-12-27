# Open links on a busy timeline page

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/timeline-linked-sessions.ts --mixed
```

Read a page with 13 Claude Desktop sessions and 25 Codex threads, using both bare
and qualified references. Each of three reads must return all 38 matching sources
in order with zero SDK reader queue rejections. Compare elapsed times on the same host.
