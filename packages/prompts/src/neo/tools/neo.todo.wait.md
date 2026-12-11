---
id: neo.todo.wait
---
Make a todo wait; a running worker stops. Supply until, reviewAt or probe; they combine as below.

- until, a condition: {pack: "coding", kind: "pr_merged", params: {urls: [...]}} with the exact PR URLs, ending on merge; kind "checks_passing" with the same params, ending when every named PR's CI passes (a PR with no CI never passes); {pack: "core", kind: "todo_done", params: {todoId}}; or {pack: "core", kind: "card_answered", params: {questionId}} for an open card of the same matter, ending when the human answers it. With until, reviewAt is the deadline when you are reminded if it has not ended (seven days by default); you are also reminded when a named PR closes without merging or the awaited todo is removed. The daemon verifies that the named condition exists and is still unmet before recording the wait. If the status read fails, retry the wait after the source is available. Repeating the same wait does not restart it.
- reviewAt alone: an epoch time in milliseconds up to 30 days ahead, after which the todo resumes, for example a quota reset.
- probe {every, ask}, alone or added to until, only when a started local Codex Desktop or Claude Desktop worker alone can observe the condition. every is 1–240 minutes; ask is a read-only check that reports only when the condition is met. Probes stop at reviewAt (by default one hour or four intervals, whichever is longer); then replan or set a new wait. On a report, check that the wait is still current before ending it.

reason is what the human sees the step waiting for, so name that thing; pass reason null to stop waiting. For an unstarted step prefer after on neo.todo.edit. When the step needs the human, ask with neo.question.ask linked to it, or wait on a card that already asks them. While its worker is at a prompt, a new wait is refused with worker_at_prompt, which says how to relay it; stopping a wait is still accepted.
