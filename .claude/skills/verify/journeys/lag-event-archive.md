# Lag events outlive daemon log rotation

The daemon copies event-loop block lines and `sqlite.query.slow` records into
`<log dir>/lag-archive/YYYY-MM-DD.jsonl` (UTC days). It keeps today plus 14
earlier days, so a multi-day no-block check survives the rotating daemon log.

```bash
RUN=<new empty folder under the scratch location>
env -i PATH="$PATH" HOME="$RUN/home" HYPERNEO_DATA_DIR="$RUN/data" NODE_ENV=test \
  bun .claude/skills/verify/lag-archive-check.ts "$RUN"
```

The helper boots an isolated test daemon on a fresh synthetic DB. It uses a
20 KB log with one rotated generation, blocks the event loop for 1.35 s and runs
one recursive-CTE query over 250 ms. Then it writes enough filler to rotate the
block out of the log. End state: the rotated logs no longer contain the block,
the archive holds one block and at least one slow query, and the tally exits 0
with a dated row. Exit status is non-zero on any miss.

For a real daemon, read the archive with the tally (read-only):

```bash
bun scripts/daemon-lag-tally.ts <log dir>/lag-archive/*.jsonl --since <ISO> --until <ISO>
```

It prints daily block count and worst block. Count slow queries per day with
`grep -c '"message":"sqlite.query.slow"' <log dir>/lag-archive/<day>.jsonl`.
Synthetic CI coverage: `tests/unit/1-core/core/lag-event-archive.test.ts`.
