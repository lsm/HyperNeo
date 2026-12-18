# Merge topic variants

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/ask-one-per-matter.ts large` with a fresh scratch output directory.

Inspect `mergeMs` in the proof log. The Neo caller merges Books and B OOKS into Reading across 20,000 settled matters. Expect 10,000 changes, 5,000 Trips and 5,000 unlabelled matters. A retry changes zero rows. Neither call may scan or update topics on the main thread.
