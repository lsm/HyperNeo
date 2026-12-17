# Sweep a renamed repository

Run `bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/coding-issue-reminders.ts` with a fresh output directory.

The isolated daemon watches the old name among 20,000 unrelated aliases.
Expect one reminder linking to issue 41 under the new name, no duplicate
on the second sweep, zero directAliases, a reported sweepMs and exit 0.
