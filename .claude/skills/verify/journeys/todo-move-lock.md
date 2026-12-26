# Move a todo with a long delivery history

Run [the signed step journey](retarget-restart.md) for the move and restart paths.
Expect one replacement per step and the unrelated delivery to survive.

For timing, use a fresh synthetic file database in WAL mode on each revision.
Start with the doing todo from the retarget test. Add 30,000 other todos with
sessions, 120 doing and the rest done. Add 100,000 deliveries to unrelated
workers with 2 KiB messages, all but three completed.

Run the move repository's claim inside BEGIN IMMEDIATE through COMMIT. Clear
the move fact between runs outside the timed interval. Discard one warmup and
compare the medians of seven samples for the SELECT and the full transaction.
Check EXPLAIN QUERY PLAN for an indexed search on delivery target adapter
and ID. The claim should succeed. A pending send to that same worker on the
same daemon must still prevent a move.
