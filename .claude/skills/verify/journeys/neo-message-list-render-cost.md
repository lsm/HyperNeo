# A long Neo conversation stays cheap to type into

Follow SKILL.md for resources, build and cleanup. The helper starts an isolated
daemon with 200 synthetic Neo replies in one conversation, pairs a headless
Chrome with a synthetic code, opens `/neo` at 1024x1366 with 4x CPU throttling,
and presses "Load earlier saved conversation" until all replies show.

```sh
NODE_PATH=<playwright node_modules> VERIFY_BROWSER=<chrome binary> \
  bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/neo-message-list-perf.ts msg-after
```

It types 16 characters into the composer and records main-thread time per
keystroke, then sends 20 `neo.changed` events 400 ms apart and records time per
refresh. `<label>.json` holds `entries`, `perKeystrokeTaskMs` and
`perRefreshTaskMs`; `<label>.png` is the conversation. A label containing
`-n<count>` seeds that many replies; `-typeprofile` and `-typetrace` record a
CPU profile or Chrome trace of the typing.

Compare a base build against the change build with the same settings. Typing
cost that grows with the number of messages is a regression. The focused
contract is `NeoPublicConversation.rows.test.tsx`.
