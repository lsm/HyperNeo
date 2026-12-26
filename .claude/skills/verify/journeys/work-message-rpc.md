# Work, question, workspace and default model RPCs

Use this after changing the handlers behind `work.*`, `settings.model.*`,
`settings.provider.usage`, `workspace.*`, `question.*`, `session.unarchive` or
the attachment and message image routes. It boots an isolated daemon, sends,
reads, archives, restores and starts HyperNeo sessions against the mock model,
and writes one line per call with ids and times masked.

```bash
.claude/skills/verify/with-run.sh \
  .claude/skills/verify/work-message-rpc.sh 9314 /absolute/evidence/after.txt
```

Require `PASS`. For a change that must not alter behaviour, run it on the old
and the new handlers and `diff` the two files.
