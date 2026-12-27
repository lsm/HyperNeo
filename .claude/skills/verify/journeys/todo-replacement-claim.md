# Recover a moved todo once

Run [the restart move](retarget-restart.md) and [interrupted start recovery](neo-todo-start-recovery.md) with separate fresh evidence directories.
Check that the old worker stops, each moved step starts once and only one competing recovery commits.

For the interval between those operations, run the "late recovery" case in
`packages/daemon/tests/unit/4-space-storage/storage/neo-todo-start-recovery.test.ts`.
It delivers the first claim's recovery after the move has cleared the old worker and a new start has been claimed.
The stale receipt must leave the todo unbound and emit no table changes.
After the new recovery and another late receipt, only the replacement should be listed as the worker reporting on the active todo.
