# Scheduled work

Scheduled has two actions. A reminder posts its text in the owning chat without running a model. A scheduled task creates an ordinary Todo with the approved instructions each time it fires.

Only the local human can approve a scheduled task. The existing preview shows the instructions, dates and time zone. Saving the preview creates one Matter for the schedule. Each occurrence adds a Todo to that Matter. The existing Todo flow selects the model and effort, dispatches the worker, handles provider limits and sends work notifications. The worker response records a result, not independent verification of an external outcome.

The scheduler owns cadence, missed occurrences and job claims. It checks the owner and claim again when the Todo is written. The Todo ID derives from the schedule ID and due time. The Todo and run record commit together, so retries cannot create a duplicate. Existing scheduled tasks get their Matter at the next occurrence. A later occurrence reopens the same Matter if it has been settled. If all routes are unavailable, the Todo stays blocked and its normal retry control reruns model selection. Already opened legacy sessions finish under their original notification policy.

In Scheduled, open a task's Matter to see its Todos and open their conversations. Pause or end the schedule to stop future occurrences. Existing Todos keep their normal controls and history. To change the approved instructions, end the schedule and confirm a replacement. Editing and sending early stay available for direct reminders.
