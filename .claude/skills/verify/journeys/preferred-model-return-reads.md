# Preferred model return

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/preferred-model-return-reads.ts` with a fresh scratch evidence directory.
The daemon runs its boot pack sweep for 30 s. Require zero `mainReads` made by the preferred-model return, which lists the SQL it ran on the main thread.
