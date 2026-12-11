# Reply to a human message that is still queued

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence \
  .claude/skills/verify/neo-reply-while-queued.ts
```

The helper owns an isolated daemon, a fresh HOME and DB, a GitHub stub and a
local fake model. It holds the first model request of a Neo turn open, then
closes the session's input gate and sends two more human messages, so they stay
queued; only one gets a reply. The gate stands in for anything that holds input
until the turn ends; the proof does not exercise the cause of a delay.

Through the real MCP adapter it requires:

- unknown, foreign and partly unknown `replyTo` lists are refused;
- a progress acknowledgment of the queued message is accepted and the message
  stays queued;
- after the turn ends and the gate opens, both messages are delivered; the
  acknowledged one reads `acknowledged`, not `answered`, and the other `read`;
- a later linked reply makes it `answered`.

Evidence is `neo-reply-while-queued.json`. The publications are sent by the
helper as Neo, so the model's own choice to reply early is not proven here.
