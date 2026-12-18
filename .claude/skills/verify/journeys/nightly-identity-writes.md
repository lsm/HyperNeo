# Persist workspace identities before cleanup

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/topic-merge.ts` with fresh scratch output.

Check that the nightly job records the local Git root for Archive and removes the unused project. Inspect `nightlyMs` and require zero `mainIdentityWrites` alongside zero `mainFolderReads` across 20,001 synthetic folders.
