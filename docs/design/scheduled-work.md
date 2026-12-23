# Scheduled work

Scheduled answers three questions.

- **When?** Use the existing schedule clock. The web form offers once or daily in the local time zone. The scheduler also supports intervals and calendar rules.
- **What?** A reminder writes its text to the owning chat without running a model. A task sends the approved instructions to a fresh worker conversation for that occurrence. Ordinary work runs there. Use the existing escalation path when coordination or a decision needs Neo.
- **When should I hear about it?** A reminder is itself a notification. For a task, choose every result, failures only or silent. These choices govern routine chat reports. They never grant permissions or suppress required approvals.

## One flow

In Scheduled, choose New reminder or task. Leave the task option off for a reminder. Turn it on to see the notification choice and model-use notice. Review the instructions, dates, time zone and reporting choice before confirming. Only a local human can authorize a task, even once. Keep the existing signed preview and recurring confirmation.

Use the same owner list, pause, resume, end and history controls. Editing and sending early remain direct-reminder actions. To change an authorized task, end it and confirm a replacement. Ending stops future occurrences and preserves history.

## Boundaries

The existing scheduler owns timing, missed occurrences and job claims. Recheck the owner and job claim at handoff. Use a stable session identity per due time. Run the task in the owning conversation’s workspace, or the configured workspace root if the conversation has no workspace. If the selected workspace is unavailable, mark the run failed. Create the session, queue the ordinary mailbox message and advance the schedule in the same transaction. Delivery means the work was handed off.

The normal session owns execution, permissions and recovery. A terminal session result or failure updates that occurrence once. Report to the original conversation only if it is still current. An older result cannot overwrite the latest summary. A completed turn does not independently verify an external outcome.

Reuse the existing queue, sessions, run history and chat publications. Scheduled has no separate task list, evidence checks, model router or retry policy.
