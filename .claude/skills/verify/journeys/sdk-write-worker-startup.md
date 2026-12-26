# SDK writes through runtime workers

Use Bun 1.5.0 and a fresh isolated directory for each helper. Run
[owned input withdrawal](lane-b-owned-input-withdrawal.md) first. Queue an input
over WebSocket, withdraw it twice, then withdraw a materialized deferred message.
Both jobs must retain the withdrawal reason, health must respond, and the main
connection must report zero withdrawal SQL attempts.

Run the public writer helper in [live routing](sdk-message-live-routing.md)
and the [transaction worker](sdk-transaction-ops.md) helper. Both evidence files
must report success and rollback with the main connection read-only. These runs
exercise source workers. Compiled worker path handling has separate coverage in
the runtime worker URL tests.
