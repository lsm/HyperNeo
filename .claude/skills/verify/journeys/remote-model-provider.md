# Remote model provider lookup

Run `bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/provider-list-read.ts` with a fresh absolute evidence directory.
The local client selects an offline provider from 10,000 synthetic records. Check that the model carries the provider ID and falls back to its model ID for the name. Require exit 0 and zero main-thread provider lookups.
