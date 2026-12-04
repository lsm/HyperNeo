# Answered-card records

Run from the source tree with the pinned Bun and dependencies installed:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/answered-card-records.ts
```

The helper starts an isolated daemon and drives the local and paired WebSocket
RPCs. It answers two cards by button with a human message between the answers,
then quotes a reply card in chat and records that answer through
`neo.question.recordReply`. The snapshot shows all three answers in
chronological order, including the child whose parent is off the ask page and
the reused goal ask. A card from another conversation and an agent-resolved
card are absent. It checks the open-card membership flags, the `neo.open`
result, both paired human/relay request orders, and the Neo MCP result. The
first MCP read has a legacy Neo binding and no conversation row. It checks all
six membership flags and confirms the read leaves that row unreserved.

Pass requires wrapper exit 0. The evidence JSON records the observed answers
and the membership flags.

The helper also reads a stored start answer, fits a coded Chinese record, and
seeds 10,000 historical answers plus 31 recent ones. It checks the actual
query plan uses the partial index, the two answers at the cutoff are ordered
by ID, the same 30 survive reload, and the wire payload fits the byte limits.
