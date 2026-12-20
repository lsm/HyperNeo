# Stop a turn stuck on a confirmation

Use the isolated daemon. No model call, key or Desktop host is used.

```sh
.claude/skills/verify/with-run.sh .claude/skills/verify/stale-waiting-turn.sh <port>
```

The script creates a HyperNeo session, stops the daemon and records the session
as waiting on an in-app confirmation, as a restart days later leaves it. After
relaunch, `neo.session.archive` refuses with `busy`. `work.stop` then returns
`stopped: true`, the turn reads `idle` (or `interrupted`), no answer is written to the
transcript, and a second archive returns `archived: true`.

On a tree without the change, `work.stop` returns `stopped: false`, the turn
stays `waiting_for_input`, and archive keeps refusing with `busy`.
