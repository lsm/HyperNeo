# Withdraw a standalone merge approval after a request for changes

From the checkout root, use the pinned Bun and a fresh evidence path.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/question-retire-when.ts --standalone-merge-card
```

The isolated daemon checks a synthetic PR through a GitHub stub. Changing the
head and sweeping retires the old card without a press. On a new card, the
human replies through RPC asking to fix CI before merging. The fixture marks
the reply consumed and supplies its ID to the Neo MCP turn.

Check that asking for edits and permission to merge in the same reply keeps
the decision open. A request to fix CI before merging still permits withdrawal.
Check that status questions, praise, negative instructions and Chinese reports of completed edits
keep the card open even when Neo claims a change was requested.
Check that an uncited withdrawal, a reply outside the turn, a false quote and
a reply to another card fail. The cited request retires only its own card.
The public reader shows no answer and no human approval. A fresh card still
requires a button press.
