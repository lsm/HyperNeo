# Memory consolidation

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/memory-consolidation-reads.ts` with a fresh scratch evidence directory.
The daily consolidation runs over 6,000 synthetic memories in 10 Spaces. Require zero `mainReads` of the memory tables and compare `elapsedMs`.
