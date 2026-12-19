# Command Code as a provider

The helper starts an isolated daemon in its own process and answers `https://api.commandcode.ai/provider/v1` inside that process; other non-loopback requests get a 404. It adds Command Code with a synthetic key through `providers.create`, reads its models over the authenticated local WebSocket, then sends one message for a chat-only model through the provider's real local bridge.

It checks that the model list is the one Command Code returns, that the key and the `CommandCode-Session-Id` header reach the chat endpoint, and that the agent's own environment never holds the key.

```bash
bash .claude/skills/verify/resource-check.sh && \
  bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/command-code-provider.ts verify
```

Inspect `command-code-provider.json`, `cleanup.json`, `proof.log` and `run-status.json`. A real Command Code account and a full agent turn are outside this journey.
