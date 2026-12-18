# Agent memory pages

Run `bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/agent-memory-page.ts` with a fresh absolute evidence directory.
The daemon serves the first and last pages over RPC with 20,001 synthetic memories. The first page caps at 100 entries, excludes the newer entry in another Space and orders ties by key. The final page contains one unread entry. Require exit 0 and zero main-thread page queries.
