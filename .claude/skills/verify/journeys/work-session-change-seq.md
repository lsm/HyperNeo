# Work session rows carry a change position

The work session sync gives each changed `work_sessions` row its own
`change_seq` and leaves unchanged rows their number, so a client cursor can
resume from it. Rows also carry `archived`.

Build web first (the launcher waits for `/`), then:

```sh
VERIFY_MOCK_PORT=<free port> .claude/skills/verify/with-run.sh \
  .claude/skills/verify/work-session-change-seq.sh <free port>
```

The script seeds two Claude Code transcripts in the isolated HOME and a
`claude` stub whose `agents --json` lists one of them as live. Without that
stub the Claude Code scan fails (`claude` is not on the isolated PATH) and the
sync writes nothing. It waits for the first sync, touches one transcript,
restarts the daemon and waits for the next sync.

Pass: marker `migration_552` and the `archived` and `change_seq` columns; two
distinct numbers after the first start; after the restart the untouched row
keeps its number and the touched one gets a higher number. It ends with
`PASS:` and exits 0.
