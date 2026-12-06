# Deliver read-only probes for a waiting desktop worker

Run the isolated daemon proof with a fresh evidence directory and pinned Bun.

```bash
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/neo-wait-probe.ts
```

The helper uses `operation.invoke` to set and clear waits, reads the human-facing
Work status and schedule history, and runs the daemon's registered scheduler and
worker-input jobs at controlled due times. A synthetic Codex Desktop adapter
represents the receiving thread. A synthetic unconfirmed send exercises the
schedule's occurrence receipts. The first wait interrupts a running turn, and
the first probe reaches the still-open thread in `stopped` status. An archived
thread ends the schedule without a send. The helper checks that unsupported workers are
refused, busy wakes are skipped, repeated idle wakes reach the same thread,
queued probes coalesce and expire, and the old schedule ends even while the
worker is busy. It requires zero Neo messages for unmet or expired probes. A
separate reminder must skip source reads while busy and read its source on the
next idle occurrence.

The driver's refresh job must leave a probed wait in place at its deadline,
and the pack sweep must list it for Neo review. An ordinary time wait resumes.
The helper reads the one-hour and sixteen-hour defaults on the Work surface,
checks that a skipped probe does not postpone review, accepts an earlier
explicit deadline, and checks that a met `until` condition releases the wait
and ends its schedule.

The wrapper records the process exit code and preserves `neo-wait-probe.json`
and `proof.log`. Installed desktop transport and model behavior require their
own native journeys.
