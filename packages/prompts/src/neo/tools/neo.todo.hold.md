---
id: neo.todo.hold
---
A hold means the human set a todo aside: it stays put with no timer until the human releases it. Only the human sets a plain hold. To ask the human to start, resume or remove a step, pass decision true and make reason the question in their language; the daemon opens a decision card. Pass reason null to release a hold; after releasing a started todo, use neo.todo.continue to resume its worker. When a step waits for a condition, a time or another todo, use neo.todo.wait instead; never open a decision card just to pause a step.
