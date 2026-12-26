# The stored event for each webhook type

Read shared setup in `../SKILL.md`. After changing how GitHub events are normalized,
post one signed webhook of each type to an isolated server and compare the stored rows
with the same run on the base source. Run from the worktree root:

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence \
  .claude/skills/verify/github-webhook-event-rows.ts
```

`github-webhook-event-rows.json` holds nine `200` statuses and nine rows without row
ids or arrival times. A behaviour-preserving change gives a byte-identical file. It
covers `issue_comment`, review, review comment, review thread, `pull_request`,
`check_run`, `check_suite`, `branch_protection_rule` and `merge_group`. Polled events
are covered by [the poll types journey](session-events-github-poll-types.md).
