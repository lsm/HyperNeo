# Wait for a review on an exact head

Neo can add a todo whose check is `coding.pr_reviewed {url, head, by?}`, so a read-only
cross-model review of one design PR head has a check that is not already met.

1. Launch an isolated daemon as in the Launch section, then run
   `bun .claude/skills/verify/pr-reviewed-check.ts <port> "$RUN"`.
2. It seeds two `doing` todos with `pr_reviewed` checks (one for the PR's current head, one for
   another head) and a recorded review-stage fact on the current head by a Codex agent.
3. End state within about 3 minutes: the current-head todo is `done` with evidence naming that head;
   the other-head todo stays `doing`. `evidence/pr-reviewed-check.json` holds both rows.

Not covered: the Neo `neo.todo.add` refusal text (unit tests) and any GUI.
