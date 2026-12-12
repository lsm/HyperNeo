# The human gets a card for issues nobody took

Use shared isolation and cleanup in [Verify HyperNeo](../SKILL.md).

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/coding-issue-card.ts
```

The helper boots a synthetic daemon with a Neo session and watches one synthetic
repository over RPC. A fake `gh` answers only the issue search, with twelve open
issues an agent filed. HTTP is disabled.

The real coding sweep sends each issue's two `coding.issue_unclaimed` reminders, and
Neo takes every round through the real mailbox. A minute before the schedule ends no
card exists. At the due time `neo.snapshot` shows one card for the repository: its
document lists the oldest ten and its text says two more wait, in English and
Chinese. A later sweep adds no second card and no reminder.

The proof answers "Let Neo take them" over `neo.question.answer`. The next sweep opens
a card for the other two, and the ten start new episodes with a first reminder each.
Once a read finds the two assigned, their card retires.

Inspect `coding-issue-card.json`.
