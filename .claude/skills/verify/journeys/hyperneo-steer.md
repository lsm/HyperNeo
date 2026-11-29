# Steer a running HyperNeo session

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence \
  .claude/skills/verify/hyperneo-steer.ts
```

The helper owns an isolated daemon, a fresh HOME and DB, a GitHub stub and a
local fake model on ephemeral ports. It checks that `work.adapters` lists
`steer` for `hyperneo`, then sends `work.send` with `mode: "steer"` to an idle
session and expects `not_open` with nothing handed over.

It starts a turn in a second session and holds the first tool-capable model
request open, so `work.status` reads `running`. It steers a unique marker into
that session through `work.send` and waits until the marker row is consumed by
the live query. It then answers the held request with a `Read` tool call. The
pass condition is that the first model request after the tool call carries
both the tool result and the marker, and three seconds later the session still
has one result: the input joined the running turn instead of starting a new one.

Evidence is `hyperneo-steer.json` in the evidence directory: every model
request seen, the adapter row, both `work.send` replies and the marker row
status. Browser rendering and real provider traffic are not exercised. The
refusal is checked when the steer is admitted: a turn that ends just after that
check can take the steer as the next turn, which this proof does not exercise.
