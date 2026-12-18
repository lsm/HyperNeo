# Compare attached daemons at todo creation

Run the [isolated MCP journey](automatic-todo-routing.md) with Bun 1.5.0.
It connects two synthetic peers through the work operations and intercepts each
start at the driver. No account or external worker is needed.

Require exit zero. In `usage-routing-record.json`, check both Claude Code and
Codex Desktop. Each reads local, far and near once. All show 21% five-hour use.
Local shows 15% weekly use with seven days left. Both peers show 37%, with
seven days left on far and 1.3 days on near. Before the fix only local was read.

Both winners must name near and explain the 1.3-day reset. Check that Codex uses
the peer-only model, both deliveries use the receiving workspace, and the returned
worker references name the winning daemon.

For HyperNeo, verify that the peer returns separate provider readings. The
automatic winner must be `hyperneo@near/roomy` with 37% used and a reset in
1.3 days. Explicit ranking on that peer must skip the exhausted and signed-out
providers for their respective reasons.
