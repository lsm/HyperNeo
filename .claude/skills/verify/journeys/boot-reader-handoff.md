# Database reads at the first client connection

Run with the pinned Bun version from the repository root.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/evidence-directory \
  .claude/skills/verify/boot-reader-handoff.ts
```

The proof uses an isolated database and local credential. It holds one real SQL
worker request before any client connects, authenticates a WebSocket, and reads
the session list before releasing the held request. The list must use a
different worker. Keep `boot-reader-handoff.json` and the clean wrapper exit.
This checks request isolation. Measure memory separately on a packaged daemon.

Repeat with `--headless` after the proof script path. The daemon waits 20 seconds
without connecting a client. The held read must already use the background lane
before the first client connects.
