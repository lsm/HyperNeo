# A Claude registration change syncs its adapters at once

The daemon watches `~/.claude/sessions`. Any change there, and any Claude
Desktop mods exchange, queues a sync of `claude-code` and `claude-desktop` a
second later (one pending run per adapter), so a session that stops outside
HyperNeo reads `stopped` in `work_sessions` within about two seconds instead
of up to 60.

Build web first (the launcher waits for `/`), then:

```sh
VERIFY_MOCK_PORT=<free port> .claude/skills/verify/with-run.sh \
  .claude/skills/verify/claude-registrations-sync.sh <free port>
```

The script seeds one Claude Code transcript, its registration file and a
`claude` stub that lists it as a live background session. It waits for the
first sync to write the row as `running`, then empties the stub's list and
deletes the registration file. No RPC is called.

Pass: the row turns `stopped` with a higher `change_seq` within 10 s, and the
adapter sync jobs name `claude-code` and `claude-desktop`. It ends with
`PASS:` and exits 0.
