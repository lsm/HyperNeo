---
id: neo.todo.hold
---
A hold means the human set a todo aside: it stays put with no timer until the human releases it. Only the human pauses or resumes a step. When the human asks you in chat to pause or resume one, pass humanMessage, the id of that message; never pause or resume a step on your own. To ask the human to start, resume or remove a step, pass decision true and make reason the question in their language; the daemon opens a decision card. Pass reason null to release a hold; after releasing a started todo, use neo.todo.continue to resume its worker. When a step waits for a condition, a time or another todo, use neo.todo.wait instead; never open a decision card just to pause a step.
