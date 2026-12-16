# Keep a follow-up while a paired worker starts

Use a fresh evidence directory with the paired daemon fixture.

```sh
VERIFY_PROOF_PREFIX=p bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/paired-session-archive.ts --follow-up
```

Two isolated daemons pair over RPC. Neo calls `neo.todo.continue` through MCP
before the start claim and again while the todo is doing but has no session.
The fixture binds the worker and advances the
registered input and mailbox jobs directly. Binding alone must leave the inbox
empty. Send the initial instruction through `work.send` and check all three delivery
receipts on the assigning daemon.

Require a zero wrapper exit and `ownerExit` of zero in `archive.json`.
The receiving session's SDK inbox must show `Original request`, `Early follow-up`
and `During startup` in order, once each, as recorded in `followUp.received`.
