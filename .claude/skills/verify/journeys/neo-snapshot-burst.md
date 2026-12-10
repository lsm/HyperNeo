# Neo change bursts coalesce snapshot reads

The open Neo page reads `neo.snapshot` after `neo.changed` and
`neo.session.notices`. A burst of those events must cost at most one read in
flight plus one trailing read, not one read per event.

Build web for the checkout first (see Launch in SKILL.md), then:

```sh
chmod +x .claude/skills/verify/neo-snapshot-burst.sh
VERIFY_EXPECT_COALESCED=1 .claude/skills/verify/neo-snapshot-burst.sh "$EVIDENCE"
```

The script launches an isolated daemon, pairs a headless Chromium page, opens
`/neo`, then sends ten `neo.session.mute` calls back to back on one RPC socket.
Each call emits one `neo.changed`. The page counts the `neo.changed` frames it
receives and the `neo.snapshot` frames it sends, and writes
`snapshot-burst.json` and a screenshot to the evidence directory.

Pass: exit 0, `changedEvents` at least 10, `snapshotReads` from 1 to 5. A burst
that spans several read round trips legitimately costs more than two reads, so
the bar is half the burst, far below one read per event. Without
`VERIFY_EXPECT_COALESCED=1` it only records the counts, for a before run on an
older build.
