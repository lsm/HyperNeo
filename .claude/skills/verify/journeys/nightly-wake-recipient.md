# Deliver the next nightly topic reminder

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/topic-merge.ts` with a fresh evidence directory.

The second due run starts after project cleanup has settled. Expect one mailbox message per run for the same main Neo session. Compare the second run's `wakeMs` and require zero `mainWakeReads`.
