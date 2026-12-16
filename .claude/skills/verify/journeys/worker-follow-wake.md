# Check a running worker for a pending question

Run the [worker report journey](worker-report-context.md) with 20,000 synthetic
sessions. For the active job, measure wakeMs from the first follow context
response until the next todo lookup. The first direct todo, matter, session
or pack fact read in this interval adds a modeled 350 ms delay.

Require positive wakeMs, zero wakeReads, unchanged plan and job IDs after
refresh, rejection of the stale draft and exit 0.
