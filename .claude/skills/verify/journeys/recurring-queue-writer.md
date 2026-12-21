# Recurring queue admission on the DB writer

Run on the pinned Bun with the shared proof wrapper. The helper opens its own
ephemeral daemon and uses a fresh synthetic database and HOME. It needs no
provider or model mock.

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/recurring-queue-writer.ts
```

The registered processors run six due jobs. Each job must complete and leave
one scheduled successor with the original payload. Driver health must move its
existing successor earlier. Two concurrent admission attempts must preserve
each existing successor and create a single disk cleanup job. Health RPCs
bracket the run. The evidence records the job outcomes and counts dedupe and
reschedule SQL on the main connection. The baseline fails that count. The fix
must leave it at zero.

This journey covers the daemon scheduler and database path. It does not need
a web UI or a real driver session. The [driver housekeeping journey](driver-checks-in-sweep.md)
covers the minute scheduler and its queued sweep.
