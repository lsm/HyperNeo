# Provider settings list

Run `bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/provider-list-read.ts` with a fresh absolute evidence directory.
The settings request must return all 10,000 synthetic providers in sort and creation order, disabled and unavailable. Require exit 0 and zero main-thread provider list queries.
