### Heap samples in the lag report

In an isolated proof directory with Bun 1.5.0, simulate a scheduling pause by
advancing the sampling clock two milliseconds per read. Run only the report case
with this preload. The separate block-only case needs the real clock.

```bash
cd packages/daemon
printf '%s\n' 'let elapsed = 0; performance.now = () => (elapsed += 2);' > "$RUN/pause.ts"
bun test --preload "$RUN/pause.ts" ./tests/unit/lib/event-loop-lag.test.ts -t 'keeps the lag line stable'
```

Before the fix the initial read triggers `blocks_only`. The healthy tick skips
its sample, but the blocked tick still samples the heap. The resulting report
shows 900000000 → 910000000 bytes. After the fix expect a 1490 ms warning and
910000000 → 100000000 bytes. Run the file again without the preload to
check that expensive samples still trigger block-only mode.
