# A chat send reaches the daemon once

Covers the legacy chat composer's send path (`useSendMessage` and
`planMessageSend`). Build web first and use the shared isolation in SKILL.md.

```bash
NODE_PATH=<playwright modules> VERIFY_BROWSER=<chromium> VERIFY_MOCK_PORT=<free> \
  bash .claude/skills/verify/with-run.sh \
  bash .claude/skills/verify/chat-send-admission.sh <free-port> <abs-evidence-dir>
```

The script launches an isolated daemon with the mock model, creates a chat
session over RPC and pairs a headless browser. The browser sends one message and
sees it in the transcript. It then stops the daemon: the composer must turn
disabled, so the offline queue and the missing-hub queue are not reachable from
this UI and stay covered by the `planMessageSend` unit tests. After the daemon
restarts on the same data dir, a second send must appear. After reload each
message is shown exactly once.

Evidence: `observed.json`, `daemon-down.png`, `after-reload.png` and
`daemon.log`. Require exit 0 and the `PASS chat send admission` line.
