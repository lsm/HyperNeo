# Neo's own todo lands in the right matter

Run this journey with the pinned Bun and the guarded wrapper in SKILL.md.
Use a fresh absolute directory for each run.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/todo-placement-wire.ts verify
```

The helper starts an isolated daemon and adds todos through the operations MCP door as
the bound Neo session, and through `neo.matter.propose`. Human actions (yes, Track, drop)
go through the public RPC. Require all of these in `todo-placement-wire.json`:

- A follow-up of an unfinished step joins its matter. A follow-up of a step finished two
  days ago opens one matter in the same project, names that step and shows no card. The
  next follower shares it, and after it settles another is refused `follow_up_settled`.
- `askId` with unrelated work is refused `not_in_matter`. Work that names nothing is
  refused `proposal_required`. After a yes, all first steps are accepted by `askId`. When one
  todo of a `neo.matter.propose` batch is refused, none is written.
- Dropped, unanswered, session-request, relay-tracked and goal-only matters are refused
  `not_authorized`. A matter the human tracked is accepted, live and later.
- A step with a target that never started is refused; a done step with no target opens.
- A follower naming a pull request of an open matter joins that matter.
- Another session's matter is refused `not_owned`, and a local call with no `input` is
  refused `input_required`.
- When the matter settles just before the write, add and propose return
  `placement_changed` on the writer worker and on the fallback. No todo or worker
  binding is written.
- A plan finished three days ago takes its first step and can then settle done. A goal
  step still lands in the goal's matter.

Every refusal compares the matter, todo, binding and card counts before and after. There
is no browser or provider turn.
