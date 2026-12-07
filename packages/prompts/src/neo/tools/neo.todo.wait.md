---
id: neo.todo.wait
---
Make a todo wait; a running worker stops. Supply one of:

- until, a condition: {pack: "coding", kind: "pr_merged", params: {urls: [...]}} with the exact PR URLs, ending on merge; kind "checks_passing" with the same params, ending when every named PR's CI passes (a PR with no CI never passes); or {pack: "core", kind: "todo_done", params: {todoId}}. You are reminded at reviewAt (seven days by default), when a named PR closes without merging, or when the awaited todo is removed.
- reviewAt alone: an epoch time in milliseconds up to 30 days ahead, after which the todo resumes, for example a quota reset.
- probe {every, ask}, only when a started local Codex Desktop or Claude Desktop worker alone can observe the condition. every is 1–240 minutes; ask is a read-only check that reports only when the condition is met. Probes stop at reviewAt (by default one hour or four intervals, whichever is longer); then replan or set a new wait. On a report, check that the wait is still current before ending it.

reason is what the human sees the step waiting for, so name that thing; pass reason null to stop waiting. For an unstarted step prefer after on neo.todo.edit. When the step needs the human, use neo.todo.hold with decision true or neo.question.ask.
