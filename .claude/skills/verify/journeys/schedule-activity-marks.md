# Schedule changes reach a paired client as marks

Use SKILL.md's isolated proof wrapper with a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/schedule-activity-marks.ts
```

The helper starts an isolated daemon and a paired WebSocket client that joins
the `work.activity` channel. Over `operation.invoke` it creates a session
schedule, pauses it, resumes it and deletes it. After each step it waits for
the channel to publish the mark, then reads `work.activity.read` with
`marks: true` from the previous cursor.

Pass: the baseline lists `markKinds: ["desktop", "goal", "schedule"]`; every step publishes a
`schedule.changed` mark live, and the cursor read returns exactly one
`schedule.changed` with the schedule id and its target, including after the
delete; the list is empty at the end. `observed.json` holds the pages. It ends
with `PASS:`.
