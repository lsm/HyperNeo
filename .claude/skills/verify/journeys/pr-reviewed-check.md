# Wait for a review on an exact head

Neo can add a todo whose check is `coding.pr_reviewed {url, head, by}`, so a cross-model
review of one PR head has a check that is not already met. It passes when the GitHub login `by`
has submitted a review on exactly that head.

1. Launch an isolated daemon as in the Launch section, then run
   `bun .claude/skills/verify/pr-reviewed-check.ts <port> "$RUN"`.
2. It seeds two `doing` todos (one for the PR's current head, one for another head) and serves a
   stub `gh` review list where `codex-reviewer[bot]` reviewed the current head.
3. End state within about 3 minutes: the current-head todo is `done` with evidence naming that head;
   the other-head todo stays `doing`. `evidence/pr-reviewed-check.json` holds both rows.

Not covered: the Neo `neo.todo.add` refusal text (unit tests) and any GUI.
