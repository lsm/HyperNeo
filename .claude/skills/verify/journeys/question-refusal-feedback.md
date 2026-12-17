# A refused answer leaves chat connected

Follow [Verify](../SKILL.md) for isolation, browser dependencies and a fresh
web build. Choose a new absolute evidence directory and run from the repo root.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/question-retire-when.ts --standalone-merge-card --web
```

The synthetic GitHub stub serves an open pull request. Check that the MCP
receipts for explicitly scoped standalone requests contain
`merge_card_scope_conflict`. The browser should show no refusal text.
A valid standalone approval still accepts Merge.

The fixture then creates another approval and starts tracking the pull request.
Pressing Merge in the Simplified Chinese inbox now fails. Check
`refused-answer.png` for a localized notice, the still-open card and no
connection error, Reconnect button or settings link. The answer stays empty
in `receipts.json`. Keep the screenshots and run status.
