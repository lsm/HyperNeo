# Pending event digest, on and off

The turn-end digest of external events is rendered by Space. The daemon keeps only the digest
message ID prefix and the outcome type the flush reads.

Boot a real daemon in both modes with [the Space plug-ins journey](space-plug-ins.md). Both
`space-plug-ins.json` files must show `pass: true`.

The render itself needs a workflow worker with pending deliveries, so check it with:

```bash
cd packages/daemon && bun test \
  tests/unit/5-space/runtime/render-pending-digest-pipeline.test.ts \
  tests/unit/5-space/runtime/space-runtime-external-events.test.ts \
  tests/unit/1-core/agent/query-mode-handler-external-event-digest.test.ts
```
