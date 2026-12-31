# Daemon writes run on the DB gateway's single writer

Use a fresh synthetic run, with no provider, real HOME, real DB copy, GUI or
port 8399. From the worktree root:

```bash
RUN=$(mktemp -d /private/tmp/hn-db-gateway-XXXXXX)
mkdir -p "$RUN/home"
env -i HOME="$RUN/home" PATH="$PATH" NODE_ENV=test HYPERNEO_DATA_DIR="$RUN/data" LOG_LEVEL=warn \
  bun .claude/skills/verify/db-gateway-writer.ts "$RUN"
```

Expect four `ok` lines: session-event ingest commits once and dedupes, the Claude feed
purge deletes in batches and keeps the Codex row, a job claim sent during the purge
completes on the same writer, and cleanup keeps young jobs. The helper uses a short
idle timeout and pauses after the ingest, so the later writes also exercise
waking a writer after a quiet period. The gateway test for a write arriving
during retirement checks that it waits for the old connection to close.

For memory and cold-call timing, run the mixed replay in [compiled worker
startup](compiled-worker-startup.md) on both builds. Compare time to the first
operation after idle separately from warm requests. Retain the post-work
samples so transient peaks cannot be mistaken for resident memory.
