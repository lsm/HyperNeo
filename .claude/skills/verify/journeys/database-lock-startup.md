# Daemon startup after a stale database lock

Use the shared isolation and resource setup in [Verify](../SKILL.md).

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/database-lock-startup.ts
```

The helper seeds a fresh database directory with a previous-boot lock pointing
to the live proof process. It starts the source daemon with an ephemeral loopback
port, isolated home and no provider configuration. Require a listening port and
a graceful exit with code zero. The baseline exits before listening and reports
that another daemon owns the database. Keep both runs' daemon logs and exit
statuses.
