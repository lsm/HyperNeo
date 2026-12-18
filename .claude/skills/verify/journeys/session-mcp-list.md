# Session MCP override precedence

Run `bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/session-mcp-list.ts` with a fresh absolute evidence directory.
Open the session tool list over RPC with 20,000 synthetic servers. Check that the session overrides its Space, the Space overrides the registry and a different session has no effect. Require a missing-session error, zero main-thread reads and exit 0.
