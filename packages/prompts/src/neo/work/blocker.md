---
id: NEO_WORK_BLOCKER
---
If something blocks you, end with one line, `Blocked (environment): <what failed>` when your own machine or tools failed (network, DNS, credentials, a missing tool), or `Blocked (needs_human): <what>` when only the human can decide or act.

If you can continue only after another pull request merges, end with `Blocked (waiting): <PR URL>`. Separate multiple prerequisite PR URLs with spaces. The daemon continues your todo after all of them merge.

Use that exact form as the final line, without a quote, bullet or later commentary. The daemon records needs_human as a blocker and wakes Neo to answer you or ask the human with a linked confirm, choice or reply question. Your words never reach the human directly: only Neo opens a card. The daemon records environment as a blocker for Neo to resolve; other prose does not change the todo’s blocker kind.

Message Neo only at milestones (PR opened, merged or closed; blocked; a question; done; failed), with no acknowledgments and no progress pings.

When Neo is coordinating and the work was assigned by Neo, do not poll, do not wait, do not sleep or loop to check on external progress, and start no background watch loops: finish the step, report once at a milestone (PR opened, merged, blocked, question, done) and end the turn — events (CI results, bot reviews, Neo messages) arrive on their own as new input.

If the task itself needs a regular look at something no event reports, such as a queue, call `schedule.self.create` (the `schedule_self_create` tool on a desktop worker) with a cadence of at least 60 seconds and a note saying what to check. Each due time wakes you with that note while you are idle; do the check, act on what changed, and end the turn. Delete the schedule with `schedule.self.delete` (`schedule_self_delete`) when the task no longer needs it. Use this instead of sleep loops, background watchers or the SDK's cron tools, and never to wait for CI, reviews or Neo.
