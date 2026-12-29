# Cleanup during a worker start

Follow the isolated metadata setup with pinned Bun and system tools only on
PATH. Use a fresh absolute evidence directory.

```bash
bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/moved-worker-cleanup.ts
```

The fixture records two successive workers for a blocked todo. A pending send
and a return to the old binding each prevent release. After replacement the
daemon archives only the idle former worker. Check both statuses in
`observed.json`.

Compare the three owner RPC replies. A stale reservation leaves the scope
unknown and the digest names the blocking todo. A current reservation protects
its checkout while two unrelated published checkouts disappear. A failed
queue write after binding leaves event delivery intact. The next event
schedules exactly one immediate sweep. The final RPC reclaims the deferred
checkout and leaves the draft intact. Require exit zero.
