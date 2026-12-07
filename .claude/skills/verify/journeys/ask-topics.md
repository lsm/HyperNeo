# Matter topics and read receipts

Use the shared isolation, resources and cleanup in [SKILL.md](../SKILL.md).
The helper starts a daemon on an ephemeral loopback port, with a fresh HOME
and synthetic DB. It needs no provider, browser, real worker or external HTTP.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/ask-topics.ts verify
```

Through the production MCP adapter as Neo, `neo.matter.propose` trims a topic,
leaves an omitted topic unset and refuses a 13-cell pick. Propose, edit and add
a todo from a direct human input with `HyperNeo`, `neo-ios`, `支付` and a
12-cell pick made of five CJK characters and a family emoji. An invalid edit or
add leaves the stored topics unchanged. Editing a dropped matter returns the
existing `ask_settled` receipt.

Repeating the same proposal returns the same matter and approval card. Seed a
synthetic focused session link and record its outcome through `neo.matter.outcome`.
Both read RPCs return the recorded outcome on the open matter across restart.

On the WebSocket, `neo.snapshot` keeps the legacy topic fields. Both
`neo.ask.*` and `neo.matter.*` readers return the same topic, completed todo and
history with their respective field names. Repeat these reads after restarting
the daemon. Inspect `ask-topics.json` and `proof.log` in the evidence directory
and confirm both recorded ports are closed.
