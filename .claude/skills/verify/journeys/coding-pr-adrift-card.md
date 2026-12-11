# The human gets a card for a pull request nobody moves on

Use shared isolation and cleanup in [Verify HyperNeo](../SKILL.md).

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/coding-pr-adrift-card.ts
```

The helper boots a synthetic daemon with a Neo session and watches one synthetic
repository over RPC. It seeds two conflicts nobody owns. `gh` and HTTP are disabled.

The real coding sweep sends `coding.pr_adrift` reminders. Each round is taken by Neo
through the real mailbox (deferred, then consumed), so three reminders count as got.
A minute before the schedule ends no card exists. At the due time `neo.snapshot`
shows one card per pull request in Neo's session, with no fourth reminder. Its text
and option codes render in English and Chinese through the web dictionaries.

While the cards are open a later sweep adds nothing. The proof answers one with
"Leave it" over `neo.question.answer` and closes the other: the first stays quiet,
and the closed one's card retires. A new head on the first starts a new episode with
a new reminder.

Inspect `coding-pr-adrift-card.json`.
