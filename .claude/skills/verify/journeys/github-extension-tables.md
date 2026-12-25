# GitHub repositories with Space turned on, off and on again

Prove that the watcher reads Space's repositories only while Space has registered its
tables. A synthetic `gh` on the daemon's `PATH` answers every GitHub path, so no key or
network is used. Run from the worktree root with a fresh absolute evidence folder
outside the checkout:

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence \
  .claude/skills/verify/github-extension-tables.ts
```

Three real daemon-only processes open the same database in turn. With Space on, a session
subscribes to one repository's events and a Space watches another. The subscription row is
seeded directly. `github-extension-tables.json` must show `spaceOn` and `spaceBackOn` with
both `sessionRepo` and `spaceRepo` true, and `spaceOff` with only `sessionRepo` true.
`spaceRowUnchanged` must be true: turning Space off keeps its rows.

Space registers the 15 `space.github.*` requests, so `missingOn` must be empty and
`missingOff` must list all 15. `refusedWatch` must say there is no handler.

The webhook address belongs to the daemon and must answer in both modes: `webhookOn` is 200
with one Space, `webhookOff` is 401 because the Space's secret is no longer read, and
`unknownPath` is 404.

With Space on, polls run through `space.github.pollOnce`. With Space off, the proof lowers
the polling interval and waits for the daemon's own timer. Real GitHub is not covered. The
webhook check uses `packages/daemon/main.ts`; the web UI server is not covered.
