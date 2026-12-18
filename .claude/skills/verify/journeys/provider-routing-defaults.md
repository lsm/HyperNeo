# Provider defaults and available alternatives

Run the [automatic routing journey](automatic-todo-routing.md) and require exit zero.
Use the MCP responses and intercepted starts in `usage-routing-record.json`.

- A two-step task on a provider without tiers chooses its second model, the declared
  default, with medium effort. Before the fix it received low effort.
- Excluding the cheap model leaves the other eligible model available.
- A provider-only request keeps that provider. If the automatically chosen provider
  later becomes ineligible, the second replacement uses the eligible peer.
- A Codex display name resolves through the synthetic native catalog to `native-id`
  with medium effort in `neo.todo.read`. The fixture accepts only `model/list`.
