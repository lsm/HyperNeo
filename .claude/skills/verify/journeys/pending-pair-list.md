# Pending pairing requests

Run `bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/pending-pair-list.ts` with a fresh absolute evidence directory.
The paired client should see only the two pending requests among 20,000 synthetic codes, oldest first. Only the first has phone confirmation. Require exit 0 and zero main-thread pairing code reads.
