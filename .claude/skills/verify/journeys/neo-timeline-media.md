# Neo timeline media

Run from the worktree with Bun 1.4.4 and a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/neo-timeline-media.ts
```

The isolated daemon reads six synthetic asks through the production conversation
reader and confirms the timeline RPC is registered. Check parity with
the existing asks reader for images with and without saved thumbnails, legacy and
current staged-video text, and a 63-link retry chain whose original ask is off
page. Cycles and missing links, including a request in another conversation,
yield no video references. A paired caller receives the existing unavailable
preview state for local-only artifacts.

The query plan shows indexed image, retry parent and artifact context lookups in
the history statement. Evidence records two separate preview metadata reads per
page and nearest-rank p95 from the first metadata lookup through page assembly
over 200 samples after 20 warm-ups. Run the [full RPC performance gate](neo-timeline-rpc.md)
for the end-to-end budget.
