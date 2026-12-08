# Worker reports reach Neo in an attention round

Use shared isolation and cleanup from [Verify HyperNeo](../SKILL.md).

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/worker-question-wire.ts
```

The helper uses ephemeral daemon and loopback model ports. It sends one done
report through the authenticated worker session door and another through a real
worker SDK turn using the typed MCP `report` tool. Both wait for a round.
It sends a blocker with a question through the session door and observes one
Neo SDK request with the question, the original report and both progress notes.
The question is staged for Neo to relay when human input is needed. The sender
cannot choose the attributed worker or open a human card.

Repeats return the original worker receipts before and after Neo consumes the
round, and the worker conversation records the original report and kind.
A second question is retried after a simulated undelivered round. It receives
a replacement admission and keeps that receipt on another retry. An image-only
blocker is accepted, reuses its receipt on retry and carries the original image
into its round.

Keep `observed.json`, the model request files, `cleanup.json` and `proof.log`.
The helper disables external registry servers, SDK tool search and the SDK
sandbox for this synthetic transport run. It makes no claim about GUI rendering
or OS sandbox enforcement. See [round commit](neo-attention-round-commit.md) for
the media, handoff, coverage and expiry cases.
