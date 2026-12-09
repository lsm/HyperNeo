# An ask that carries out an outside plan keeps every lane under its plan todo

Run from the repo root with the shared isolation setup in `../SKILL.md`.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/source-plan-admission.ts
```

The helper starts an isolated daemon and calls Neo's real operations over the MCP handler:

- `neo.matter.propose` without `sourcePlan` is refused by the schema; with a link the card
  text ends with `Source plan: <link>`, and with `null` it ends with `No source plan.`;
- on an ask that states a source plan, `neo.todo.add` without `plan` is refused by the
  schema, and a first todo that is not a plan is refused with `plan_todo_missing`;
- after the plan todo, a lane without the plan in `after` is refused, a lane after the plan
  is added, editing that lane to `after: []` is refused, and removing the plan is refused;
- passing `sourcePlan` on an existing ask is refused with `source_plan_fixed`.
- `neo.question.ask` whose `input` opens a new ask is refused with `source_plan_required`
  without `sourcePlan`, stores the link when given, and refuses `source_plan_fixed` when
  the same input passes it again.

The approved ask is a fixture row; the job processor is stopped, so no model turn runs.
Two lanes follow the plan so that editing one is not refused for leaving the plan with no
steps. Keep `observed.json`, `proof.log` and the wrapper exit status.
