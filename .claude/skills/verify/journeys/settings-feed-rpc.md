# Settings, voice, MCP registry, skill and message feed RPCs

Use this after changing the handlers behind `settings.global.update`, `voice.*`,
`mcp.*`, `skill.*`, `message.*` or `liveQuery.*`. It boots an isolated daemon,
drives each family through success and refusal paths over the WebSocket, runs one
turn against the mock model, changes session tools through the canonical choice operation,
and writes one line per call with ids and times
masked. `dialog.pickFolder` is left out because it opens a window on the screen.

```bash
.claude/skills/verify/with-run.sh \
  .claude/skills/verify/settings-feed-rpc.sh 9313 /absolute/evidence/after.txt
```

Require `PASS`. For a change that must not alter behaviour, run it on the old
and the new handlers and `diff` the two files.
