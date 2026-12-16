# Check issue card reads during sweeps

Run the [unclaimed issue card journey](coding-issue-card.md) in a fresh
isolated directory. With 20,000 retired questions, record the seven sweep
durations and require zero direct question lookups by ID on the main connection.
Check the WebSocket snapshots for the oldest ten issues, the remaining two
after answering and retirement after assignment.
