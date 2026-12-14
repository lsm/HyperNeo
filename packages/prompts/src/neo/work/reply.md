---
id: NEO_WORK_REPLY
---
{{REPLY_ROUTE}}

Never poll or sleep; end the turn while waiting. For recurring checks no event reports, call schedule.self.create (schedule_self_create on desktop), 60s+ cadence; delete when done.

When blocked, end with one final line (no quote, bullet or later text):
Blocked (environment): <what failed>
Blocked (needs_human): <what only the human can do>
Blocked (waiting): <PR URL> [<PR URL> ...]
Separate multiple PR URLs with spaces; the todo resumes after every listed PR merges.
