# An idle worker gets a pull request reminder when work is needed

Use shared isolation and cleanup in `../SKILL.md`. This proof boots one fresh
synthetic daemon on an ephemeral loopback port with the job processor stopped.
It uses no model, provider, browser or external HTTP.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-coding-idle-open-pr.ts
```

The helper seeds started todos with pull requests and ledger states and runs
the real pack sweep twice at each time with a controlled clock. Observe
`neo-coding-idle-open-pr.json` and the `neo_notes` and `mailbox` queues:

- A running review stays quiet. Half an hour after the review bot reports a timeout on the
  head, a stuck step names the pull request and quotes the bot. It repeats until a
  verdict arrives.
- Running CI stays quiet after four hours, even with a spent reminder budget.
- A pull request that starts failing CI produces one digest entry.
- A running worker produces no idle digest entries.
- A todo that waits for its own pull request to merge still reaches Neo: one hour after
  that pull request went into conflict, and 24 hours after the last push to a draft.
- A merged pull request leaves the idle worker available for Neo's next step.

The proof covers queued notices. It seeds GitHub observations and leaves
model consumption unverified.
