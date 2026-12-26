# Mailbox failure notices and work handoffs reach Neo

Use shared isolation and cleanup in [Verify HyperNeo](../SKILL.md).

```sh
HYPERNEO_SPACE=off bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-attention-mailbox-handoffs.ts
```

Send a handoff to busy Neo with a desktop tool profile through authenticated
`work.send`, then tick the daemon's registered expiry processor for a message
that Neo sent. The original
message reads as failed. Neo's message reader shows a single round that contains
the P1 failure and the full P2 handoff, including its sender address and original
message ID. Let the normal delivery processor
dead-letter another expired input and check that Neo gets one more P1 notice.
Human work sends to Neo and handoffs to ordinary sessions arrive as standalone
messages. Simulate an unavailable attention target during another send. The
handoff stays queued. After the target returns, settle Neo and check that the
retry is still held. Advance the proof clock to the ten-minute batch deadline,
settle again and check the P2 round for the original message ID and text.
The wrapper saves `mailbox-handoffs.json` and removes
the isolated daemon data. No model turn or browser is needed.
