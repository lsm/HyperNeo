# Neo memory review schedule session lookup

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/neo-memory-review-session-reads.ts` with a fresh scratch evidence directory.
The daemon publishes `neo.changed` 20 times, each of which ensures the memory review schedule. Require zero `mainReads` of the Neo session binding lookup made from the RPC handler wiring.
