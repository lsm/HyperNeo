# Recover a repository owner during nightly cleanup

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/topic-merge.ts` with a fresh evidence directory.

The job must assign the canonical repository alias to Archive from its legacy alias, preserve the local Git root and remove the unused project. Compare `nightlyMs` across runs with 20,001 synthetic folders and require zero `mainBackfillReads` in the proof log.
