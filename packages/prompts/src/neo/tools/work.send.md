---
id: work.send
---
Message existing work by the ref from work.find, work.start or work.status. Agents need a todo on an accepted human request. Neo may use notice:true only to reply to a session that messaged it. Only Neo or the human can send across daemons. A local Neo send or queue that gives an open worker a todo it is not already running must name provider (unless the adapter fixes it), model and effort matching the worker's recorded values; otherwise it is refused identity_required with notSent:true, so start a fresh worker instead.

- mode: auto uses the adapter default and fits most sends; local input is stored and waits while the worker runs. steer reaches a running turn now and queue waits for the next turn; both need that capability in work.adapters and refuse without sending otherwise. Space agents take auto only. A HyperNeo steer refuses not_open with notSent:true when no turn is running. Never retry or queue an uncertain steer.
- For claude_cli_login_expired, tell the human to run `claude auth login`; retrying cannot help. To let the human follow a Claude Desktop worker from the phone, use work.remoteControl; workers start with it off.

The receipt (executionId, inputId) belongs to that ref and daemon. Only notSent:true proves nothing was accepted; after any other failure, or unconfirmed:true, check work.status with the receipt before retrying. Do not resend a held receipt. Acceptance or delivery never proves the work was read, rendered or finished.
