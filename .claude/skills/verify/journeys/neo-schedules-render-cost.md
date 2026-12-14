# The Scheduled tab opens quickly with hundreds of schedules

Follow SKILL.md for resources, build and cleanup. The helper starts an isolated
daemon with 200 synthetic reminders on one Neo session (every, daily cron and
one-shot cadences, each with a last run), pairs a headless Chrome with a
synthetic code, opens Your work at 1024x1366 with 4x CPU throttling, and clicks
the Scheduled tab.

```sh
NODE_PATH=<playwright node_modules> VERIFY_BROWSER=<chrome binary> \
  bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/neo-schedules-perf.ts schedules-after
```

`<label>.json` holds `rowsAtOpen`, `openTaskMs` (main-thread time from the
click until the rows settle) and `perRefreshTaskMs` (20 window focus refreshes
600 ms apart). `<label>.png` is the open tab. A label containing `-n<count>`
seeds that many schedules; `-openprofile` records a CPU profile of the open.

Compare a base build against the change build with the same settings. The
focused contract is the long-list test in `SessionSchedules.test.tsx`.
