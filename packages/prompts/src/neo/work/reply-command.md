---
id: NEO_WORK_REPLY_COMMAND
---
Report milestones with hyperneo send <Neo> --kind <done|blocked|question|failed> "<text>". For a human decision use --kind question --question '{"todoId":"{{TODO_ID}}","title":"…","options":["…","…"],"language":"en"}' "<text>" (2–6 options, ≤80 chars each, en | zh-Hans) and stop and wait; coordination questions omit --question. If the send fails or finds no assignment, send the same via message.send to the sending Neo with todoId: "{{TODO_ID}}" inside question.
