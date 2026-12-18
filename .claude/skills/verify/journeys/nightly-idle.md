# Defer nightly cleanup during active use

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/topic-merge.ts` with a fresh scratch output directory.

The last of 20,000 synthetic prompts is recent. Expect no tidy message and one job scheduled exactly three hours after that prompt. Check `idleMs` and zero `mainIdleReads`. After the prompt ages out, expect one tidy message and one pending successor.
