# A todo with a doer closes only after the doer has nothing left

Run from the repo root with the shared isolation setup in `../SKILL.md`.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/todo-remaining-decide.ts
```

The helper starts an isolated daemon with one doing todo whose core evidence check
passes and whose doer is a local session. It closes the todo through Neo's
`neo.todo.edit {done: 'met'}` and checks each step on the real operations:

- the first close is refused with `remaining_unreported`, and the doer's question is
  queued in `work_delivery_inputs` with the instruction quoted;
- when that queued question's outcome is a failure, the todo is blocked with
  `remaining_unsent`, and the next close queues the question again;
- the doer's `message.send` with items `["next PR"]` makes the next close queue
  "Continue with: next PR";
- every answer goes through the `report` tool, the only reply tool a computer-control worker has;
- the doer's `[]` answer lets the close finish the todo, and `neo.todo.read` returns the
  result text sent with that answer, not the doer's later closing remark.

The doer role and the failed delivery outcome are fixtures; the job processor is
stopped, so no model turn runs. On `dev` before the Decide slice the first close
finishes the todo. Keep `observed.json`, `proof.log` and the wrapper exit status.
