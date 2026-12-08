# Pack preference changes ride along in an attention round

Use the isolated daemon setup and cleanup in [Verify HyperNeo](../SKILL.md).

```sh
HYPERNEO_SPACE=off bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-attention-preferences.ts
```

Save two different values for one synthetic preference through the human RPC
and retry the first save with the same value. Check that the saved value is
current and that an idle signal with only preference changes sends nothing.
Send a worker blocker through the message operation and read Neo's deferred
input through the authenticated session messages RPC. One round contains the
blocker in P1 and both distinct changes in P4. The repeated save adds no line.

The evidence is in `pack-preference-round.json`. The helper uses no model,
browser or real external service.
