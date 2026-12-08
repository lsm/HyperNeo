# A due Neo schedule enters a P1 attention round

Use the isolated daemon setup in [Verify HyperNeo](../SKILL.md).

```sh
HYPERNEO_SPACE=off bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-attention-scheduled-wakes.ts
```

Create one-shot reminders through the authenticated schedule RPC and fire them
through the daemon's registered job handler. Interrupt the new Neo occurrence
after admission, then retry the job. An occurrence queued before the upgrade
keeps its standalone wake. The retry adds one run receipt with the original
ID. The new Neo occurrence reaches the session in one P1 round. A reminder
addressed to a plain session keeps its standalone message and occurrence ID.

Record a synthetic terminal for the consumed round. Conversation history
shows the original schedule and that round's summary. Both Neo wakes are
reachable by cursor even with the same fire time. Inspect
`scheduled-wake-round.json` for the delivered input and history. The wrapper
closes the test daemon and removes the synthetic data. No model, browser, or
live deployment is involved.
