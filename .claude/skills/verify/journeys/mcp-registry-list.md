# MCP registry list

Run `bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/mcp-registry-list.ts` with a fresh absolute evidence directory.
The isolated daemon lists 20,000 disabled synthetic servers through the registry RPC. Check decoded arguments, creation order and the undated entry at the end. Require exit 0 and zero main-thread registry queries.
