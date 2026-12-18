# Reassign work that was harder than estimated

Run the isolated [automatic routing journey](automatic-todo-routing.md) with a fresh
evidence directory. Before the change an investigation without an estimate fails
with `estimate_required`. Require exit zero and inspect `usage-routing-record.json`.

- An unestimated investigation gets medium effort.
- The synthetic worker cannot flag another todo. Two reports for its own small
  task leave the running session and requested model unchanged.
- One `neo.todo.retarget` dispatches one replacement. The intercepted `work.start`
  and public `neo.todo.read` agree on Opus at medium effort. The stored rule is
  `harder` with no pending flag. No provider or external worker runs.
