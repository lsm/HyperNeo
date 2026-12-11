# A human message reaches a turn that is over the compaction limit

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence \
  .claude/skills/verify/steer-before-compaction.ts
```

The helper owns an isolated daemon, a fresh HOME and DB, a GitHub stub and a
local fake model on ephemeral ports. Sessions compact at 60% of a 200k window.

`duringTurn`: the second model answer reports usage over the limit and starts
twelve reads, so the daemon's mid-turn context check sees the limit crossed
before the SDK compacts. The SDK then compacts inside the turn and the next
model request is held open. Two human messages sent now must be consumed while
that request is still open, and the request after the next tool call must carry
both in order. The session must end with one `auto` boundary and no `manual` one.

`atTurnEnd`: the turn ends over the limit, so the daemon compacts. Two human
messages sent while the summary is being written must wait for it, then reach the
model once each and in order. The session must end with one `manual` boundary.

Evidence is `steer-before-compaction.json`: the model requests with the human
markers each one carried, the boundaries and the message rows. Browser rendering
and real provider traffic are not exercised.

Not covered: a message that arrives while the last answer is being written starts
a follow-up turn, and the compaction queued at the first turn's end still holds
later input until that follow-up turn ends.
