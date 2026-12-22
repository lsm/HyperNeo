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
Check the remaining allowance (one of two steps after one settled report) and the dated handoff in `summary-report-n1-detail.png`.
Repeat with `summary-report-phone-n1` for the 390px dark view at 125% text.
Press Enter to expand the reports. Verify the dated original and follow its
task link to the highlighted deposit record in `report-todo.png`.

Run the same helper with `matter-link-n2` and `matter-link-closed-phone-n2`.
From Inbox, press Enter on View goal. Check the linked detail ID and title
focus. Press Enter on Back to goals. Without switching tabs, verify both
goals are visible and the linked goal has keyboard focus, including the
archived goal inside the expanded Finished group on a narrow screen.

Repeat with `matter-link-other-n2`. The linked goal belongs to a separate
session. View goal must still open it by ID. Back must show exactly the two
original goals without adding the linked goal to this session's list.

Run `editor-n1` and `editor-phone-n1` on a fresh daemon. Cancel a new
goal, then start again. Switch to Inbox mid-answer and return to Goals.
Expect the same text and keyboard focus in the unfinished answer.
Review the target, evidence and limits from the top of the preview.
Double-click Draft for review. Expect one unsent message, no new goal
and no automatic work. Inspect `preview.png` at both widths.

Repeat with `editor-linked-phone-n2`. Open View goal from Inbox while partway
through an answer. Check that the detail takes focus and the editor is hidden.
Resume draft must restore the unfinished answer and its keyboard focus.

Run `editor-cap-phone-n1`, `editor-chat-cap-n1` and `editor-matter-cap-phone-n1`
to set a two-step cap from Goals, chat and an open matter. Check the preview
and unsent draft show the same limit. No goal starts.

Run `editor-partial-phone-n1` to choose Just one run while typing a condition.
The unsent task must include that condition. Run `editor-once-n1` to change
a limit twice and abandon an intermediate edit. Expect focus to return to
the edit button and the original limit to appear crossed out. The draft
contains only the last saved limit and the evidence source. No goal starts.

Run `editor-matter-n1`. Choose Follow as a goal from Matter actions.
Check the existing comparison task and the last measured error in the preview.
Draft for review should quote that matter in chat without starting work.
With `editor-matter-race-phone-n1`, another device links a goal before
the double tap. Expect focus on that goal and no second goal. With
`editor-matter-closed-n1`, the matter closes instead. Expect a refusal.
With `editor-matter-progress-phone-n1`, a new task arrives before drafting.
Expect the updated preview to show it and require a second deliberate press.
With `editor-matter-resume-phone-n2`, open another goal from Inbox mid-edit.
Resume the draft and check that both the original matter and edited limit remain.
With `editor-matter-edit-phone-n1`, request a draft and immediately edit the
limit while the matter reloads. The editor stays open until the next deliberate
handoff. Check that chat receives only the revised limit.

Run `editor-chat-phone-n1`. A one-off training task and a daily reminder
must not show Preview as goal. For a continuing request with an explicit
finish condition, open the suggestion. Cancel leaves the message intact.
Reopen, edit the limit, and return to a single unsent request in chat.
Check that a repeating reminder with an end date is excluded too. The
goal suggestion uses the stated finish condition, so only evidence is
missing. Change the chat message while the preview is open. Draft for
review stays disabled until the person restores the original text.

Repeat with `editor-chat-manual-phone-n1` using a plain chat draft without
a finish condition. Open Goals and select Use chat draft. Expect the original
aim and a question about when to finish. Cancel must preserve the draft.

With `editor-chat-once-phone-n1`, choose Just one run after changing the limit.
Check that the unsent task retains the limit, evidence and finish condition.
Neither a direct reminder nor a request to send reminders should suggest a goal.
