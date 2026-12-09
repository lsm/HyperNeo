## Snapshot batch responsiveness

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-snapshot-batch.ts verify 9382
```

This starts a fresh isolated daemon with 181 synthetic asks. Its top 60 contain
231 todos and 66 answered questions, with instruction/report sizes shaped like
the observed snapshot. An external client sends four overlapping `neo.snapshot`
requests over the real `operation.invoke` WebSocket door. Another independent
client probes `system.health` as the burst starts. Both clients
authenticate with the disposable daemon's local RPC credential.

On regression commit `6040b602e6`, `reproduce` injects a 4 ms wait per
child/link statement and starts the health probe at the first such query. It
records four builds and 1,324 child/link reads, max lag above 1 s and a health
reply above 1 s. Current `verify` uses the daemon's reader workers and checks
max lag below 1 s and health below 250 ms. Each of the four replies must retain
60 asks, 231 todos and the exact selected session link. Summary RPC cards omit
the 66 answered questions; they remain available through neo.matter.read.

`observed.json` records response counts, max main-loop lag, independent health
latency, burst duration and reply byte sizes. The parent query observer only
measures the historical main-thread path. The focused snapshot contract checks
the current six child/link reads for the rows and step owners. The helper
restores any query observer and closes both client processes, the timer and
daemon in `finally`.

Focused contracts also exercise eight overlapping reads, later-write freshness,
scope isolation, per-request revision responses, failed-build recovery, RPC/MCP
view separation and admission, child ordering and missing links. In-flight RPC
builds share only the same requested scope until synchronous construction ends;
there is no retained snapshot cache. MCP reads keep their existing per-turn
handling. `neo.open` must still reply before deferred work discovery starts.
