# Requests that would be refused

Run `bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/unpaired-connections.ts` with a fresh absolute evidence directory.
The local client should see 500 requests, newest first, with matching counts and host or origin reasons. Require exit 0 and zero main-thread request history queries.
