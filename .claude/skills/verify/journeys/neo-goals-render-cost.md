# The Goals tab stays quiet with hundreds of goals

Follow SKILL.md for resources, build and cleanup. The helper starts an isolated
daemon with 200 synthetic goals on one Neo session, three finished rounds each,
pairs a headless Chrome with a synthetic code, opens Your work at 1024x1366 with
4x CPU throttling, and clicks the Goals tab.

```sh
NODE_PATH=<playwright node_modules> VERIFY_BROWSER=<chrome binary> \
  bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/neo-goals-perf.ts goals-after
```

`<label>.json` holds `rowsAtOpen`, `openWallMs` (click until the first goal
shows), `openTaskMs` (main-thread time until the rows settle) and
`perRefreshTaskMs` (20 `neo.changed` events 600 ms apart). `<label>.png` is the
open tab. A label containing `-n<count>` seeds that many goals; `-openprofile`
records a CPU profile of the open.

Compare a base build against the change build with the same settings. The
focused contract is the refresh test in `NeoGoals.test.tsx`.

Use the label `summary-n1` for the timed goal journey. It seeds a measured
round with a future deadline, opens its detail from the list and checks both
views show the same reading and local check time. Inspect `summary-n1.png`
and `summary-n1-detail.png` alongside the JSON receipt.

Run `summary-report-n1` to inspect a reading with a cited step report.
The list omits the report text. Open the goal and expand Step reports.
Check the dated handoff in `summary-report-n1-detail.png`.
Repeat with `summary-report-phone-n1` for the 390px dark view at 125% text.
Press Enter to expand the reports. Verify the dated original and follow its
task link to the highlighted deposit record in `report-todo.png`.

Use `editor-n1` to open New goal, cancel and start again, enter a target,
standard and evidence, then revise the limit twice. Check the original limit
is visible beside the latest one. Double activation must prepare one unsent
draft in chat and leave the daemon's goal count unchanged. Inspect `preview.png`.
Repeat with `editor-once-n1`. Just one run must preserve the edited limit,
evidence and success test in the single-task draft.

Switch to Inbox while editing the limit and back to Goals before saving.
The editor must retain both the unsaved limit and the previous answers.
Repeat with `editor-matter-n1` to check the source matter, latest result,
open work and the reply reference in chat.

Run `editor-chat-n1` and `editor-chat-phone-n1`. A single task and a
morning reminder leave the composer alone. A request to keep training
until the target is reached offers Preview as goal. Cancel preserves the
original message. Change the chat draft mid-preview and check both draft
actions are disabled. Cancel again and confirm the new text survives.
Inspect `chat-goal.png` and `preview.png` for the suggestion and edited limit.

Use Enter to save a limit and then to abandon a second edit. Focus must
return to the same Edit button both times, so Enter can reopen the limit.
