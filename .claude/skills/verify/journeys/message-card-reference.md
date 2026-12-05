# A Neo publication names an open card

Use the shared isolated proof setup in [SKILL.md](../SKILL.md). Run from the
repository root with the pinned Bun version and installed dependencies.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/message-card-reference.ts
```

The helper publishes through the registered Neo MCP operation and reads the
publication back through the human WebSocket RPC. The accepted publication
contains the question ID and its ask ID, even when the ask belongs to the
conversation through its parent. Answer the card through the human RPC and
verify that an identical retry returns the same publication. Changed retries
conflict. Unknown, foreign, standalone, answered, retired and held questions
are refused without taking the request ID, which can be reused with an open
card. The MCP refusal tells Neo how to reuse the request ID and leave
standalone questions in the Inbox.
The helper also answers a separate card immediately before the publication's
writer call, and checks that the writer refuses to store that reference.
The reader returns exactly two publications with their card references.
A separate quoted notice is then revised to carry both a quote and a card.
After answering that card, a retry returns the same revision and removing the
card from the retry conflicts. A later quote revision keeps the earlier
card-bearing request retryable and omits the card from public revision history.
The wrapper records receipts in
`observed.json` and requires exit 0.
