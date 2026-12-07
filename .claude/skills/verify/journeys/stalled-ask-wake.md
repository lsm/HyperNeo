# Idle asks reach Neo through the attention entry

Use the shared metadata-only isolated setup in SKILL.md. No model, provider,
GUI or external service is needed. Set PROOF to
`.claude/skills/verify/stalled-ask-wake.ts`, create a fresh RUN and execute it
under `env -i` with NODE_ENV=test, a private HOME and HYPERNEO_DATA_DIR.
When running from a Git archive, pass its commit SHA before the run directory
so the helper can label the evidence.

The helper starts an isolated daemon on an ephemeral non-8399 port and binds a
synthetic Neo session. It seeds open, settled, questioned, blocked and failed asks,
then invokes the production one-minute refresh handler with a fake clock. An
open ask with no todo left is one digest line (`neo_notes`) at two hours, not
before; overlapping refreshes and a daemon restart add nothing; it repeats
once, a day after the ask last changed, and never again, also after the
queue cleanup has deleted both delivered lines a month later. Settled and
questioned asks are not told, and neither is an ask with a blocked or failed
todo: that todo raises its own step. The line names its ask and says:
“This matter has nothing in progress. Add the next todo, or settle it.”
Both digest entries retain their pre-upgrade message IDs even with the new wording.

Finished asks have no standalone wake. See `neo-turn-beat.md` for their
recurring list and human card. The helper requires `neo_matters` to have no
`stalled_wake_at` column. An idle ask attached to an active or paused goal
stays quiet until the goal is completed.

Retain `evidence/result.json` and daemon output. The unit contracts in
`neo-stalled-asks.test.ts` additionally cover waiting/doing todos, a recent
ask, an open child ask, archived/deleted ask sessions and a failed tell being
made again. Neither a failed tell nor a failed query may block session
watching; a watcher failure must not suppress the note.
The observable endpoint here is durable queue admission, not model receipt;
no provider turn or live-daemon behavior is claimed. Both daemon instances are
closed in finally.
