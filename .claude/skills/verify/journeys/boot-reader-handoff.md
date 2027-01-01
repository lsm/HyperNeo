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

## Reader lifetime after a pack sweep

Run the same proof wrapper with `sweep-reader-idle.ts` and a fresh evidence
directory. Check `sweep-reader-idle.json` for four successful SQLite reads.
A reader used only by the sweep should close after five idle seconds. The next
read should reopen it. A reader shared with other background work must stay
available across the same idle interval.
