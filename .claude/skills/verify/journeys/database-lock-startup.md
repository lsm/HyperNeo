# Daemon startup after a stale database lock

Run this journey on macOS. Use the shared isolation and resource setup in
[Verify](../SKILL.md).

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/database-lock-startup.ts
```

The helper seeds a fresh database directory with a previous-boot lock
pointing to the system's PID 1, which usually has a different UID. It starts the
source daemon with an ephemeral loopback port, isolated home and no provider
configuration. The baseline exits before listening and reports that another
daemon owns the database.

Require a reachable listener, a second daemon's lock refusal after hiding only
the PID file, and a successful restart after SIGKILL with the compatibility PID
reassigned to the proof process. A graceful shutdown must remove that record.
Require startup when a legacy record names the starting process itself.
Require refusal for an empty current-boot legacy record and recovery for an
empty record that predates the boot.
Require the daemon to refuse a database with a hard-link alias, whose separate
path could otherwise select a different lock.

To prove both upgrade directions, pass an absolute file containing
`packages/daemon/src/storage/database-lock.ts` from the revision before this
change. For example, save it with `git show REV:packages/daemon/src/storage/database-lock.ts`
before invoking the wrapper and pass the file as the last argument. The legacy
child uses that implementation inside the source CLI. Require old and new
daemons to refuse startup while the other version holds the database and start
after the holder exits. A forward wall-clock step must leave a live legacy lock
in place. The older daemon must also start immediately after the current daemon
is killed. Keep both runs' daemon logs and exit statuses.
