# Idle asks reach Neo through the attention entry

Use the shared metadata-only `proof-run.sh` wrapper in SKILL.md. No model,
provider, GUI or external service is needed. Set PROOF to
`.claude/skills/verify/stalled-ask-wake.ts`. When running from a Git archive,
pass its commit SHA as the helper argument so the evidence identifies the tree.

The helper starts an isolated daemon on an ephemeral non-8399 port and binds a
synthetic Neo session. It seeds open, settled, questioned, blocked and failed asks,
then invokes the production one-minute refresh handler with a fake clock. An
open ask with no todo left holds one line at the two-hour threshold. Settling
immediately leaves the line held. The helper advances the clock by the
ten-minute batching window and settles again to trigger the round. Mailbox
delivery uses wall time to match timestamps written by the database worker.
Neo's inbox receives one P3 round per notice. Overlapping refreshes and a daemon
restart add nothing. The notice repeats once a day after the ask last changed. After
queue cleanup removes both delivered notes, refreshing still adds no duplicate. Settled and
questioned asks are not told, and neither is an ask with a blocked or failed
todo: that todo raises its own step. The line names its ask and says:
“This matter has nothing in progress. Add the next todo, or settle it.”
Both held entries retain their pre-upgrade message IDs even with the new wording.

Finished asks have no standalone wake. See `neo-turn-beat.md` for their
recurring list and human card. The helper requires `neo_matters` to have no
`stalled_wake_at` column. An idle ask attached to an active or paused goal
stays quiet until the goal is completed, then joins the round started by
already due entries.

Retain `evidence/result.json` and daemon output. The unit contracts in
`neo-stalled-asks.test.ts` additionally cover waiting/doing todos, a recent
ask, an open child ask, archived/deleted ask sessions and a failed tell being
made again. Neither a failed tell nor a failed query may block session
watching; a watcher failure must not suppress the note.
The evidence records both P3 messages queued for the isolated session. Both daemon instances are
closed in finally.
