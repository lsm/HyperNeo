# Discover local project identities

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/topic-merge.ts` with a fresh scratch output directory.

The nightly job sees 20,000 remote folder aliases and one local folder.
A synthetic Git command supplies the local root. Check that Archive receives
its identity, the empty project disappears, and the tidy message retains
the settled matters. Inspect `nightlyMs` and expect zero `mainFolderReads`.
