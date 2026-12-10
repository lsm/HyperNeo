# work.activity reaches a paired client as it happens

Use SKILL.md's isolated proof wrapper with a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/work-activity-event.ts
```

The helper starts an isolated daemon and a paired WebSocket client that joins
the `work.activity` channel, after the daemon has marked the Neo session's
memory review schedule, so that mark stays out of the fixture counts. It reads the first snapshot page, then: a synthetic
worker reports `done` to Neo through `message.send`; Neo sends one instruction
to a missing worker and one to the worker through `work.send`; the worker is
archived. A second client then reads from the cursor published right after the
report. The fixture then records 101 distinct activity marks and sends one
table-change notification. The client reads them back with `marks: true`.

Pass: the channel carries the report (with `reportKind: done`), the delivered
instruction and the archive as `work.state` with `archived: true`, never the
failed send; each published page's `from` is the previous page's `cursor`;
every snapshot page holds the first page's baseline and resuming from it
replays the archive; the second client's read holds the delivered instruction
and the archive. One notification publishes two mark-only pages (100 and 1).
The opt-in read returns all three mark kinds across two pages, `more` becomes
false at the end, and `markKinds` lists desktop, goal and schedule. A read without `marks: true`
keeps its original reply shape. `observed.json` holds the pages. It ends with
`PASS:`.
