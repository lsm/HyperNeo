# Check accepted messages after worker reset and startup failure

Run with Bun 1.5.0 and a fresh scratch evidence directory for each case.

```sh
for scenario in reset-delivery startup-delivery; do
  HYPERNEO_SPACE=on bash .claude/skills/verify/proof-run.sh "$EVIDENCE-$scenario" \
    .claude/skills/verify/workflow-session-open.ts "$scenario"
done
```

- `reset-delivery` resets a worker for a running workflow task and immediately
  sends a message through the chat RPC. The model reads that message with the
  worker's tools attached, its public receipt reports delivered, and daemon
  shutdown completes.
- `startup-delivery` makes the SDK stay silent through its startup deadline.
  Five worker messages are accepted and no turn runs. Each public receipt
  reports failed with the SDK startup timeout, and all five messages have
  failed delivery in the session transcript. A sixth task message sent during
  cooldown stays queued. Simulate cooldown expiry in the isolated database
  and let the SDK respond. Only the sixth message runs and its receipt is delivered.

Require exit zero for both runs. Keep `workflow-session-open.json`,
`proof.log` and `run-status.json`. On the affected base the reset receipt
stays queued and shutdown stalls. The startup scenario reports one failure
and four queued receipts. On the initial fix the sixth message also fails.
Both cases use the real WebSocket RPC and an isolated daemon with a scripted
SDK. Browser rendering and external providers are outside this journey.
