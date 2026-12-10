# A crash does not leave a Neo clone running

Use the isolation and pinned Bun in [Verify HyperNeo](../SKILL.md).

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-clone-restart.ts
```

The helper starts one daemon in a child process and stores three sessions in the
middle of a turn: a clone that had already worked, a clone that had not answered
its brief, and an ordinary session. It kills that daemon with `SIGKILL` and opens
the same database on a second daemon.

Check the wrapper exit code and `neo-clone-restart.json`: both clones are `archived`
with nothing in the delivery queue, while the ordinary session is `active` and
has its cut turn queued again.

The cut turns are seeded rows; no model turn runs. The clone's items returning to
Neo is covered by [the attention sweep](neo-attention-sweep.md).
