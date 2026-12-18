# Nightly review requests the Desktop sweep

At `memory_review` delivery the daemon asks HyperNeo Desktop for the same
`closeEnded` sweep the driver refresh runs, waits at most 60 seconds and adds one
count-only line to the review child's brief. The child copies it into the
report details. A busy, offline or slow Desktop gives a skip line instead.

## Daemon contracts

```bash
cd packages/daemon && bun test tests/unit/1-core/neo/nightly-desktop-sweep.test.ts \
  tests/unit/1-core/neo/memory-review-schedule.test.ts
```

Expect the counts-only line, `Desktop was busy`, `Desktop was offline` and the
timeout skip, plus a delivery whose brief carries the line.

## Locked Mac (needs ssh access to a laptop running HyperNeo Desktop)

1. Have a worker open a Chrome tab with `open_tab`, keep a human Chrome tab open,
   end the worker's todo, then lock the Mac.
2. Deliver the nightly review (or run the driver refresh).
3. Expect only the worker's recorded tab to close, or its record kept for the
   next refresh if the lock prevented inspection. The human tab stays open, no
   window is raised and no key is sent. The review report details carry a
   `Desktop window cleanup:` line with counts and no titles or URLs.
