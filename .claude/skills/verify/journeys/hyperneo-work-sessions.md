# HyperNeo sessions land in work_sessions at once

A HyperNeo session's state write updates its `work_sessions` row right away,
not only on the 60 s work session sync. The HyperNeo adapter also has
`sessions()`, so the sync covers it as a backstop.

Build web first (the launcher waits for `/`), then:

```sh
VERIFY_MOCK_PORT=<free port> .claude/skills/verify/with-run.sh \
  .claude/skills/verify/hyperneo-work-sessions.sh <free port>
```

The script waits for the startup sync to complete, creates a HyperNeo session
with `rpc:session.create` and archives it with `rpc:session.archive`.

Pass: within 10 s of each call (the next sync is 60 s away) the row reads
`done|0|<n>` after create and `stopped|1|<higher n>` after archive. It ends
with `PASS:` and exits 0.
