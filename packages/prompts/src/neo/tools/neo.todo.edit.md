---
id: neo.todo.edit
---
Edit a todo on an open ask you own: title, priority, after (for example to drop a prerequisite that was removed), or check {pack,kind,params}, which regenerates the completion sentence; set doneWhen alone to reword that sentence. deliveryScope corrects a plan's delivery scope only after the human confirms it; never use it to drop build work the plan still owns. Keep one PR per todo: addUrls pins only this todo's PR to its existing merge check; unsupported URLs are recorded without changing it.

Record evidence with done met for facts you read, or reported for a claim you cannot read; the todo finishes when its check passes. artifacts keeps saved attachments and fixed-head Git references.

For an unstarted todo, change instruction (it cannot be cleared), or give target together with an instruction to assign a worker; targets follow neo.todo.add, and a coding start uses a work.find place. When a todo with no instruction is your turn (work_missing), give it one or remove it. An unanswered card refuses the edit. Use neo.todo.wait to wait for a condition or a time, and neo.todo.hold to ask the human.
