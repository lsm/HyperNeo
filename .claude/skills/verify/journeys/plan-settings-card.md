# Change settings for a stalled plan check

Use a fresh absolute evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/coding-daemon-merge-sweep.ts plan-check plan-settings
```

The [checker journey](plan-check-attempt.md) times out a synthetic checker.
Open a question on its plan and replace it with a settings proposal. A second
proposal or late question must leave one open card. Apply through the human
WebSocket operation twice. Require one checker start, no remaining question
and a replacement link from the original. Keeping settings on the next
attempt must start no checker. GitHub and worker starts are simulated.

Repeat with `retry-unavailable` after `plan-settings` and a fresh evidence
directory. The checker cannot read the plan during the answer. Two later
sweeps must recover exactly one start from the saved application.
