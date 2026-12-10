# Goals tab refreshes on goal changes, not on a timer

Build the web app, launch a fresh isolated daemon with `launch.sh`, export
`HYPERNEO_DATA_DIR="$RUN/data"`, then run the headless helper with the same
Node/Playwright/VERIFY_BROWSER setup as the other web journeys:

```sh
node .claude/skills/verify/neo-goals-refresh-web.mjs <port> "$RUN"
```

Through real RPC it opens root Neo and creates one goal, pairs a browser and
opens `/neo` → Goals. It checks the daemon's activity reply lists `goal` in
`markKinds`, watches the browser socket for 35 s (third argument overrides) and
requires no `goal.session.list` read in that time, which is longer than the old
30 s timer. It then creates a second goal over RPC and requires it on the tab
within 5 s, without reload.

Pass when `evidence/neo-goals-refresh.json` has `passed: true`. Cards
re-reading on `neo.changed` is covered by the NeoGoals component test, not by
this journey. Stop the daemon and mock with `stop.sh`.
