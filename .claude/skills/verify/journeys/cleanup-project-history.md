# Keep projects with history

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/topic-merge.ts` with a fresh scratch output directory.

After nightly cleanup, Archive must retain its 20,000 settled matters and Unused must be gone. Check the tidy message still includes Books 20000. Inspect `nightlyMs` and expect zero `mainCleanupReads` for the project counts and alias queries.
