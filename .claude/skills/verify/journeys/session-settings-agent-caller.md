# Session settings, agent callers

Prove who may read or change another session's settings through the real operations MCP
server. Neo and local requests are decided by the daemon; any other agent needs a loaded
extension to allow it. No model turn or provider key is needed. Run both modes, each with
a fresh absolute evidence directory:

```bash
for mode in on off; do
  HYPERNEO_SPACE=$mode bash .claude/skills/verify/proof-run.sh "$EVIDENCE-$mode" \
    .claude/skills/verify/session-settings-agent-caller.ts
done
```

Both `session-settings.json` files must show `pass: true`.

- On: a Space agent reads and changes an agent session in its own Space; one in another
  Space reads as `session_not_found` and its update is `denied`.
- Off: every read by an ordinary session's agent is `session_not_found`, every update is
  `denied`, and the stored thinking level does not change.
