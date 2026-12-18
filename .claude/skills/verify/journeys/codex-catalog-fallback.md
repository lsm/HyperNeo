# Use a saved Codex route when the catalog is unavailable

Run the [isolated automatic routing journey](automatic-todo-routing.md).
The synthetic Codex adapter first resolves a display name, then fails its
next `model/list` request. The provider catalog has no matching models.
A prerequisite holds the todo so no worker starts.

Before the fix, the adapter-only start fails with `identity_required`.
Require exit zero and check the `Unavailable catalog` todo in
`usage-routing-record.json`. Its `neo.todo.read` result must show the saved
model `native-id` and high effort. The later peer checks must still pass.
