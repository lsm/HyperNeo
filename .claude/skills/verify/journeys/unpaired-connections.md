# Unpaired connections

Run `bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/unpaired-connections.ts` with a fresh absolute evidence directory.
The local client lists 500 unpaired connections alongside 20,000 synthetic paired devices. Check newest-first order including ties, counts and rejection flags. Require exit 0 and zero main-thread connection list queries.
