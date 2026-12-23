# Compare Web history placement

Follow the [Web timeline setup](neo-timeline-web.md) with base and candidate builds.
Both already use the timeline RPC, so use the after phase for both. Start them
together so the fixture timestamps display the same minute.

```sh
set -e
proof=.claude/skills/verify
run_view() {
  bash "$proof/proof-run.sh" "$EVIDENCE/$1" "$proof/neo-timeline-web.ts" --phase after --dist "$2"
}
run_view base "$BEFORE_DIST" &
base_pid=$!
run_view candidate "$AFTER_DIST"
wait "$base_pid"
for shot in newest earlier-once all-top all-middle all-bottom reloaded notice wake; do
  cmp "$EVIDENCE/base/after-$shot.png" "$EVIDENCE/candidate/after-$shot.png"
done
```

Check both logs for 56 asks, 55 publications, 14 answers and one notice.
Confirm the open question stays at the end and the wake stays out of the chat and Scheduled.
Inspect any differences for clock changes or spinner frames. Both reports must
show timeline reads and zero legacy reads.
