# Process a running worker status reply

Run the [worker report journey](worker-report-context.md) with 20,000 synthetic
sessions. Measure replyMs from the running worker status fixture to the next
checkable todo list request. The first direct todo, matter, session or pack
fact read in this interval incurs a modeled 350 ms delay.

Require positive replyMs and zero replyReads. The same plan and job must remain
after refresh, the stale draft must be rejected and the journey must exit 0.
