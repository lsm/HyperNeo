# A card closed by Neo does not come back

Use the shared metadata-only setup in SKILL.md:

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/retired-card-stays-closed.ts verify
```

The helper owns an ephemeral daemon with no provider and a refusing GitHub stub.
A synthetic worker reports `Blocked (needs_human)` through the production writers,
the clock moves past the hour, and the real refresh sweep runs. Neo opens a card
on the step. Over public RPC:

- `operations.describe` shows the human-work-decision and no-instruction/no-check
  refusals for `neo.question.retire`.
- `neo.question.retire` closes the card and releases the step to doing. Four
  later sweeps across two more hours leave the card closed.
- A worker status refresh retires the relay for a turn question that has gone
  away. After the relay is answered, an unrelated card on the same step stays open.
- `neo.todo.remove` closes the card with the todo; no card follows.
- When removing a paused step fails, Neo gets one refusal after the answered
  pause card releases the step. The helper injects the refusal at the remove operation.
- A `neo.todo.continue` the synthetic worker has yet to admit leaves its card
  waiting. Explicit retirement closes it. The worker question answer delivery
  journey covers a continue that reaches the SDK.
- `neo.question.ask` with `replaces` leaves exactly one card.
- A check that passes closes the card by itself on the next pack sweep.

`--expect-bug` asserts the old behavior for a baseline on an earlier revision:
retire succeeds and a sweep opens a new card. No model reasoning is claimed.
