# Refresh reminder progress

Run `lane-b-session-schedule-create.ts` with the `progress` argument through
`proof-run.sh`. The isolated daemon creates a reminder over RPC and adds
20,000 idle reminders for the same session.

A refresh for another session must leave the due count at two. Refreshing the
recipient must record progress and reset the count. Include a global refresh
and require zero direct list queries, a reported progressMs and exit 0.
