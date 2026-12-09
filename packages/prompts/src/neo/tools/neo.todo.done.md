---
id: neo.todo.done
---
Mark a live todo done after its outcome check passes. You can add a reason, and the daemon checks the actual outcome. For coding work, the repository's PR or CI state is the evidence. A local note cannot substitute for it. If the work is no longer needed, use neo.todo.remove with the reason. An unanswered card linked to this todo refuses completion with the question ID; wait for the human to answer it. Its session stops if it is running, unless the todo only follows a session the human tracked; the todos that waited for it start. A plan with one design PR finishes after the human signs the daemon card and that revision merges. Other plans with steps need a current check and a signoff:true card answer.
