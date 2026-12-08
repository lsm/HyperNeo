# Web schedules update on activity marks

Build the web and launch a fresh isolated daemon using [Launch](../SKILL.md#launch).
With `HYPERNEO_DATA_DIR` set to the run's `data/`, use the existing synthetic
schedule fixture and the paired browser checker:

```sh
bun .claude/skills/verify/session-schedule-web.ts "$PORT" "$RUN"
node .claude/skills/verify/session-schedules-activity-web.mjs "$PORT" "$RUN"
```

The browser opens the session's Schedules panel and Neo Work → Scheduled.
Each connection must advertise `schedule` in `markKinds`. Advance the browser
clock past 30 seconds; the open schedule view issues no list read. Pause a
schedule for the other target through RPC and wait for the real mark; the open
view stays unchanged and makes no list read. Pause the current target's
schedule through RPC; the view makes one list read and shows Resume. The
session panel checks a target with a daemon field, which the list selects by
adapter and session ID. Click Resume in each view and wait for its mark;
the view makes one list read and shows Pause.

The checker saves the observed reads and marks in `evidence/schedule-activity-web.json`
and screenshots of both views. Follow the shared cleanup instructions.
