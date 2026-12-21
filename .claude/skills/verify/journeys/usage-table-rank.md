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

## Pace, run-out and the named-provider warning

An isolated daemon has no provider readings. Run the in-process proof, which
registers synthetic providers (Anthropic at 57% of its week with 6 days left,
Kimi at 10%):

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/usage-pace-rank.ts
```

Require exit zero. In `usage-pace-rank.json` expect:

- `neo.model.rank` puts Kimi first although the saved route lists Anthropic first, and the Anthropic row has `runsOutBeforeReset: true` with a projection near 400%.
- A fully named `neo.todo.add` start on Anthropic keeps its identity and returns a `warning` naming Kimi.
- With Anthropic at 100%, a provider-only start still uses Anthropic and warns that a window is used up.
