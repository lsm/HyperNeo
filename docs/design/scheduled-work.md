# Scheduled work

Scheduled has two actions. A reminder posts its text in the owning chat without running a model. A scheduled task creates an ordinary Todo with the approved instructions each time it fires.

Only the local human can approve a scheduled task. The existing preview shows the instructions, dates and time zone. Saving the preview creates one Matter for the schedule. Each occurrence adds a Todo to that Matter. The existing Todo flow selects the model and effort, dispatches the worker, handles provider limits and sends work notifications. The worker response records a result, not independent verification of an external outcome.

The scheduler owns cadence, missed occurrences and job claims. It checks the owner and claim again when the Todo is written. The Todo ID derives from the schedule ID and due time. The Todo and run record commit together, so retries cannot create a duplicate. Existing scheduled tasks get their Matter at the next occurrence. A later occurrence reopens the same Matter if it has been settled. If all routes are unavailable, the Todo stays blocked and its normal retry control reruns model selection.

In Scheduled, open a task's Matter to see its Todos and open their conversations. Pause or end the schedule to stop future occurrences. Existing Todos keep their normal controls and history. To change the approved instructions, end the schedule and confirm a replacement. Direct reminders can be edited and show their delivery history.

The v0.74.0 tag uses the Todo dispatcher. A standalone scheduled session started on an intermediate development build keeps its transcript after an upgrade, but an unfinished scheduled run stays recorded as fired and will not publish a completion or failure report. The web task view omits fired runs. Open the original session to see its result. Future occurrences create Todos as usual.
