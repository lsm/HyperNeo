# A turn starts past a broken MCP server

Run from the repo root. It launches an isolated daemon with the mock model and
removes it on exit.

```bash
bash .claude/skills/verify/resource-check.sh && \
  bash .claude/skills/verify/invalid-mcp-server-turn.sh 9311
```

Require exit 0: a registry server with no command is skipped with its warning in
`daemon.log`, the turn still ends in a success result, and the session lists
slash commands.
