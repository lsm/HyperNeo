# A design PR does not make a todo a plan

From the repo root, use the shared isolated daemon setup in [Verify](../SKILL.md).

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/todo-plan-coding.ts
```

The helper drives the daemon's registered todo operations for coding todos
whose PRs change `docs/design/**`. A todo with `plan` unset finishes with
`neo.todo.done` only on a merged design PR. A second merged PR also passes
`neo.todo.edit` with `done: 'met'`. An open design PR refuses completion. A todo declared
`plan: true` is still refused with `plan_steps_missing`. The fixture GitHub CLI
answers only synthetic `gh pr view` reads; the log shows the merged PR was read
and that no file list or file-page GraphQL read happened. Keep `observed.json`,
`gh.log`, `proof.log` and the wrapper exit status.
