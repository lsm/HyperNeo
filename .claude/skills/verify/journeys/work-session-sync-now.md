# A work verb syncs its adapter at once

After `work.start`, `work.send`, `work.stop`, `neo.session.archive` or
`neo.session.unarchive` succeeds on a local ref, the daemon queues a sync of
that one adapter a second later (one pending run per adapter), so its
`work_sessions` row changes in about two seconds instead of up to 60.

Build web first (the launcher waits for `/`), then:

```sh
VERIFY_MOCK_PORT=<free port> .claude/skills/verify/with-run.sh \
  .claude/skills/verify/work-session-sync-now.sh <free port>
```

The script seeds one Claude Code transcript and a stateful `claude` stub that
lists it as a live background session until `claude stop` empties the list.
It waits for the first sync to write the row as `running`, then calls
`work.stop` over RPC.

Pass: `work.stop` returns `{"ok":true,"value":{"stopped":true}}`, the row turns
`stopped` with a higher `change_seq` within 10 s, and one
`work.sessions.sync.adapter` job exists. It ends with `PASS:` and exits 0.
