# Keep a wake after failed deletion

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/lane-b-session-schedule-create.ts progress` with a fresh output directory.

A different worker must receive not_found. As the owner, force schedule
deletion and job deletion to fail separately. Check that the original schedule
and pending job survive both failures. A successful retry must remove both.
Expect zero lostJobs, a reported deleteMs and exit 0.
