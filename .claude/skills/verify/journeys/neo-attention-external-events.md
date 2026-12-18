# Neo receives external events in an attention round

Use the isolated daemon setup and cleanup in [Verify HyperNeo](../SKILL.md).

```sh
HYPERNEO_SPACE=off bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-attention-external-events.ts
```

Subscribe a manual Neo session and a plain session to a synthetic PR. Publish a
review and comment through the external event service. The plain session gets
standalone notices. Neo's delivery list shows pending events, through an idle
signal. The ten-minute deadline releases one P2 round. Read it through the authenticated session messages
RPC. The old mailbox receipt prevents an event mailed before the upgrade from
joining the round. Each new event's original receipt points to the round, and
replays produce no second round. A synthetic failure of the round appears as a
failure for both events in the delivery list.

The evidence is in `external-events-round.json`. This runs without a model,
browser or real GitHub connection.
