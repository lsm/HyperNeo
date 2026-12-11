# Pull request reminders read what Neo got (build)

Use shared isolation and cleanup in [Verify HyperNeo](../SKILL.md).

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/coding-pr-reminder-build.ts
```

The helper boots a synthetic daemon on a free loopback port with a manual Neo
session and checks that the ledger has `adrift_since`. A sweep built from
`planCodingReminder` tells Neo one `coding.pr_adrift` reminder through the real
attention entry. `coding.reminder.states` runs in the daemon's reader worker and
reads it as waiting. After a daemon restart a second sweep adds nothing.

A busy round carries the reminder; the job processor defers it, and the session
messages RPC lists it as deferred. It still reads as waiting, and a sweep 30 hours
later sends nothing. Once the message is consumed it reads as got at its consumed
time, the same after another restart. The second reminder is due two hours after
that time, not earlier.

Inspect `coding-pr-reminder-build.json`. The sweep that calls these functions is
covered by `coding-pr-adrift-sweep.md`; the card and the human's answer are not.
