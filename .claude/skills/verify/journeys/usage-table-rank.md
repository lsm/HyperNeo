# Usage table on neo.model.rank

Proves the per-provider usage table reaches an RPC caller through the
operation's result schema.

1. Launch an isolated daemon (`launch.sh <port> <run>`), export
   `HYPERNEO_DATA_DIR=<run>/data`.
2. Call the operation:

```bash
VERIFY_PORT=<port> bun .claude/skills/verify/rpc.ts rpc:operation.invoke \
  '{"name":"neo.model.rank","input":{"kind":"operate","lines":[{"harness":"hyperneo","provider":"anthropic","model":"claude-sonnet-5-5"}]}}'
```

3. Expect `reply.usage` to hold one row per login with `known`, `windows`,
   `runsOutBeforeReset` and `projectedPercentAtReset`. With no provider signed
   in the row is `known: false` with null projections.

Pace, run-out and the named-provider warning need a provider reading with a
reset time. The isolated daemon has no provider credentials, so those are
covered by the synthetic-data unit tests in `packages/shared/tests/usage-routing`
and `neo-model-judge-start.test.ts`.
