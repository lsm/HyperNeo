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

The proof also edits a held report and records another report as already
consumed before trying to commit their old plans. Both commits request a fresh
plan without adding a mailbox item or recording another tell. Inspect
`neo-attention-round-commit.json` for the reply and the rejection outcomes.

A synthetic worker report enters through held-row admission. Retrying while held
or while its round is live returns the same worker receipt. After a synthetic
mailbox failure the retry gets a new receipt and its replacement reaches the
deferred message list. Inspect the stored input for text past the round preview
limit, the original image and the hash-checked handoff reference. The same
round previews an overdue review within 4096 bytes. The stored input must
include the entire review through its final sentence. A covered report
in the same round contributes neither attachment. The proof sets the replacement's consumed state through the
delivery repository and removes its completed note. Card-backed retries still
return the replacement receipt, and cardless retries can recur after ten minutes.

The helper stops the daemon and job processor. It uses no model or browser.
This journey starts at held-row admission. Worker send and relay journeys cover
the producer and model paths.
