# Neo worker state after a WebSocket disconnect

Build the web bundle from the checkout being verified. Use the isolated proof
wrapper from `SKILL.md` with Playwright on `NODE_PATH` and an installed Chromium
on `VERIFY_BROWSER`.

```sh
bun run --cwd packages/web build
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/neo-worker-activity.ts
```

The helper starts a credential-free daemon and an isolated web preview on free
loopback ports, pairs a disposable browser, and opens a matter with a bound
HyperNeo worker. It checks the worker row's Idle label from the snapshot and
Running label from live activity. It closes the browser socket, prevents it from
reconnecting while the daemon records Queued, and checks that the browser still
shows Running. It then allows reconnection and checks that the row shows Queued
and the browser resumed from its last live cursor. It then opens session chat
and checks that its own connection reads activity with `marks: true` and
receives a synthetic desktop mark from the daemon. The proof prints the mark in
a browser output element. `desktop-control-marks.md` proves the desktop controls
consume those marks.

A successful run saves `observed.json`, `run-status.json` and a screenshot of
`/neo`, then stops the browser and daemon and removes their disposable data.
