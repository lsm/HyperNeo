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
After the human replies to another open card over RPC, naming that card
returns `card_stale` with a detail that says to replace it. Neo replaces the
card through `neo.question.ask` and the same request ID then publishes with
the new card.
A separate quoted notice is then revised to carry both a quote and a card.
After answering that card, a retry returns the same revision and removing the
card from the retry conflicts. A later quote revision keeps the earlier
card-bearing request retryable and omits the card from public revision history.
The wrapper records receipts in
`observed.json` and requires exit 0.

## Web timeline

Build the current web tree with `cd packages/web && bun run build`. From the
repository root, use the [shared browser setup](../SKILL.md#launch) and run both
locales with separate fresh evidence directories:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE_EN" .claude/skills/verify/message-card-reference-web.ts en
bash .claude/skills/verify/proof-run.sh "$EVIDENCE_ZH" .claude/skills/verify/message-card-reference-web.ts zh-Hans
```

The helper publishes through the real Neo operation, then pairs a browser
with the isolated daemon. In chat, the original row yields to the message's
buttons. Click Confirm and check that the single answer sits after the human
message. Two references to the same replacement show one chip and one set of
buttons. Click the chip to open the replacement in Work, return to chat, and
answer it there. The chip disappears. An aged-out answer appears once under
the newer message and the older quote still jumps. A retired card shows its
withdrawn result. The daemon records both clicks as button answers.

Review `open-*.png`, `answered-*.png`, `replacement-*.png`, `work-*.png`,
`result-*.png` and `withdrawn-*.png`. Wrapper exit 0 is required, and
`reference-*.json` holds the on-screen text.
