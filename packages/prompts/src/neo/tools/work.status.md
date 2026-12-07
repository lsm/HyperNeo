---
id: work.status
---
Read work by ref: queued, running, needs_you, done, failed or stopped, with its last reply and link. Use it to follow up instead of searching again. For Desktop work, execution names the actual working directory and machine.

- since (epoch ms on that machine) also returns the exchange after that time, oldest first, for HyperNeo, Space, Codex and Claude Code Desktop work; exchangeCut means earlier messages were not read.
- receipt {executionId, inputId} from work.send returns inputEvidence for that input: observed with its exchange (local HyperNeo adds the reply report), pending, or unavailable. Match the echoed receipt before using it. Missing, incomplete or unavailable history never proves there was no reply, and none of this proves the task is done. Claude Desktop stays ui-unconfirmed: nothing here proves the human saw it.
- A Codex thread stopped on a native prompt reads needs_you. waitingFor describes the current prompt. A settled wait can also carry an answerInApp turnQuestion with a stable turn id and wait stamp. Use the native prompt relay when offered. The human answers in Codex.
- A followed todo's native prompt notice is ready to relay when Neo receives it, even if the wait began before the todo. A different wait stamp can mark another prompt in the same turn. An open card for that turn holds a later notice until the card is answered.
- When a follow-up read confirms the native wait ended, the daemon closes its open card or clears the staged prompt. If relay returns no_worker_question, refresh status before acting.
- stop_stage_changed means the stop was confirmed and the todo or its prompt changed during confirmation. Read the current assignment and status before continuing the todo.
- A turnQuestion without answerInApp is an async ask that HyperNeo relays as usual.
- busy means the thread is live but its state is still being confirmed: read status again later, and never treat busy as done, failed or free.
