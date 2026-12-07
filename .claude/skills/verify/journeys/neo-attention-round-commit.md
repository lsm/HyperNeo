# An attention round commits once

Use shared isolation and cleanup in [Verify HyperNeo](../SKILL.md).

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-attention-round-commit.ts
```

The helper boots a synthetic daemon on a free loopback port with a manual Neo
session. It runs the production planner and calls `neo.attention.commitRound`
through the daemon's writer gateway. Two concurrent submissions return one
mailbox receipt. The old external-event delivery path reuses the receipt under
its original key. The daemon admits one deferred message with the rendered text,
as observed through the authenticated session messages RPC.

The proof also edits a held report and uses the old digest to consume a different
report before trying to commit their old plans. Both commits request a fresh
plan without adding a mailbox item or recording another tell. Inspect
`neo-attention-round-commit.json` for the reply and the rejection outcomes.
The helper stops the daemon and job processor. It uses no model or browser.
