# A worker schedules its own wake

Run on a build host with the pinned Bun from SKILL.md. It takes about eight
minutes, because the wakes run on the real one-minute cadence.

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/self-wake.ts
```

The helper starts an isolated daemon with a scripted loopback model on a custom
(non-Anthropic) endpoint. Neo proposes two asks and the human answers both
cards over the WebSocket door. `neo.todo.add` then starts two real workers:

- A desktop worker (`desktopApps`). Its model request must list
  `schedule_self_create`, `schedule_self_list` and `schedule_self_delete` on the
  desktop MCP server. It calls `schedule_self_create` with a 60 s cadence, and no
  `canUseTool` permission callback runs for any `schedule_self_*` call.
- An ordinary worker, through `ToolSearch` and the operations MCP `invoke`.
  `everyMs: 30000` and cron `*/10 * * * * *` answer `invalid_cadence`, a 60 s
  create succeeds, a second create answers `exists`, `schedule.self.list` shows
  only its own schedule, and deleting the desktop worker's schedule id answers
  `not_found`.

A plain session nobody started as a worker is refused with `forbidden`.

The desktop worker then receives its note on consecutive due times. The model
holds its second wake for 75 s, so the next due time is recorded as
`skipped_busy`. On its third wake it deletes the schedule with
`schedule_self_delete`. The ordinary worker deletes its own after two wakes.
After both deletes the helper waits 90 s: no further wake arrives and no
`sessionSchedule.fire` job is pending.

Pass prints `self-wake PASS desktop_wakes=3 gaps_s=<~60>,<≥110> skipped_busy=<n>
ordinary_wakes=2 wakes_after_delete=0 pending_jobs=0`. The tool results, wake
times and every model request summary are saved to `evidence/self-wake.json`.
