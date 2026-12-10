# Neo's helper holds whole matters

Use the isolation and pinned Bun in [Verify HyperNeo](../SKILL.md).

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-matter-lock.ts
```

The helper script boots a daemon with one Neo session, one worker and three
matters. Each has a todo that Neo was already told about once. It runs the
daemon's registered sweep, which starts the real helper session, then calls
operations through Neo's, the helper's and the worker's own operations servers
and through the human's WebSocket.

Check the wrapper exit code and `neo-matter-lock.json`:

- Neo read `chart` first, so the round keeps `chart` with Neo and hands `login`
  and `billing` to the helper without a line about them in Neo's round;
- reads of a held matter or any of its todos carry `heldBy`, except for the
  helper itself;
- the helper can look operations up, though those calls name no matter;
- the helper's change works on `login` and is refused on `chart`;
- a worker's progress report on `login` stays out of Neo's rounds until its
  failure report ends the hold; then one round carries both;
- after that failure, and after a human edit on `billing`, the helper's next
  change there is refused with "Neo has taken this back".

No model runs and the job processor is stopped, so the helper never takes a turn.
