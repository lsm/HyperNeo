---
id: neo.todo.retarget
---
Before a todo starts, use neo.todo.edit to replace its start target, even on a queued plan step. Move a doing todo with {todoId, fromRef}. Use the current worker ref. Only an unshared worker started for this todo can move. A stale ref changes nothing.

For desktopApps, edit the listed desktop model first and omit target. For other todos, to switch settings, include target {adapter, provider, model, effort}. Omit target to reuse the stored start settings. The move keeps the place, checkout instructions and signed plan step. It confirms the old worker stopped, clears its held prompt and resumes the move after a restart. Check neo.todo.read for the new worker and startConfiguration.
