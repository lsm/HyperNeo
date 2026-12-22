# Goal status changes sync Neo cards

Run this metadata-only journey from the repository root with the runtime and
isolated setup in SKILL.md. No model turn or web build is needed.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/goal-status-card-sync.ts
```

The daemon serves the real goal update and Neo card reader over WebSocket.
Pausing leaves the card open. Archiving retires it. Resuming opens a replacement
with the same question. Completing retires the replacement. The route command
shows the pure card decision and the sync effect on the same update pipeline.
Evidence is in `card-states.json`, `route.txt`, and `run-status.json`.

The same run edits the completion standard while a confirmation is open.
Saving the same standard keeps the button. Changing it retires the card,
rejects the old answer and leaves the unrelated question open.
Edit again during a round. The stale revision must fail, then the same round
must be able to ask against the new revision. The new confirmation appears
in goal state and Inbox until the next change to the standard.
