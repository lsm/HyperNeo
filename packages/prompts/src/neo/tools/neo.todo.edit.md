---
id: neo.todo.edit
---
Edit a todo on an open ask you own: title, priority, after (for example to drop a prerequisite that was removed), or check {pack,kind,params}, which regenerates the completion sentence; set doneWhen alone to reword that sentence. deliveryScope implementation includes the build steps in sign-off. Both scopes require a build before the matter settles done. Keep one PR per todo: addUrls pins only this todo's PR to its existing merge check; unsupported URLs are recorded without changing it.

Record evidence with done met for facts you read, or reported for a claim you cannot read; the todo finishes when its check passes. artifacts keeps saved attachments and fixed-head Git references.

Before a todo starts, set or replace its start target with {todoId,target:{verb:"start",adapter,provider,model,effort}}. Pass rankingId from neo.model.rank. This works repeatedly on queued plan steps. An existing start keeps its place and checkout settings. Leave instruction and after out to preserve the signed step and its order. For a doing todo use neo.todo.retarget.

An unstarted todo's instruction can change but cannot be cleared. Include it when missing, assigning a send target or restoring a removed todo whose worker never started. Keep a signed instruction unchanged. Targets follow neo.todo.add and a new coding start needs a work.find place. When a todo with no instruction is your turn (work_missing), give it one or remove it. An unanswered card refuses the edit. Use neo.todo.wait to wait for a condition, a time or a card, and neo.question.ask to ask the human.
