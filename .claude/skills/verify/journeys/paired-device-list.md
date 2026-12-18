# Paired device history

Run `bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/paired-device-list.ts` with a fresh absolute evidence directory.
The isolated daemon pairs a synthetic client and adds 20,000 device rows. Check the public list includes the oldest revoked device and marks only the caller as current. Require exit 0 and zero main-thread device list queries.
