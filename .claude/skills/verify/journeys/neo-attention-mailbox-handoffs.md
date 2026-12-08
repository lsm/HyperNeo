# Mailbox failure notices and work handoffs reach Neo

Use shared isolation and cleanup in [Verify HyperNeo](../SKILL.md).

```sh
HYPERNEO_SPACE=off bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-attention-mailbox-handoffs.ts
```

Send a handoff to busy Neo through authenticated `work.send`, then tick the
daemon's registered expiry processor for a message that Neo sent. The original
message reads as failed. Neo's message reader shows a single round that contains
the P1 failure and the full P2 handoff. A handoff to an ordinary session still
arrives as its own message. The wrapper saves `mailbox-handoffs.json` and removes
the isolated daemon data. No model turn or browser is needed.
