---
id: NEO_WORK_REPLY
---
{{REPLY_ROUTE}}

Never poll or sleep; end the turn while waiting. To check something later, end with the timed line below; the daemon continues you then. Repeat as needed.

When blocked, end with one final line (no quote, bullet or later text):
Blocked (environment): <what failed>
Blocked (needs_human): <what only the human can do>
Blocked (waiting): <PR URL> [<PR URL> ...]
Separate multiple PR URLs with spaces; the todo resumes after every listed PR merges.
Blocked (waiting): <minutes> min: <what to check then>
