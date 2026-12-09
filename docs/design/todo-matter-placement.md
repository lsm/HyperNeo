# Where a Neo todo goes

Status: proposal, 2026-12-09. Design only. Redoes the placement design of #12313 on top of
[matters-and-questions.md](matters-and-questions.md) and
[standalone-proposals.md](standalone-proposals.md). Paths without a prefix are under
`packages/daemon/src/`.

## Why

Neo puts its own next steps into a matter the human already approved, because that needs no
card and a new matter needs a proposal. `neo.todo.add` with `askId` and no `input` resolves
that matter unchanged (`resolveNeoInputMatter`, `lib/neo/input-matter.ts`), and
`requireNeoTodoAddAsk` (`lib/neo/todo-add-operation.ts`) only checks that it is open.
Nothing ties the todo to that matter, so one matter collects unrelated work. In real use one
gathered over 200 todos in four days.

The human decided on 2026-12-03: Neo does the obvious next step without a card, each matter
is its own card, matters stay flat, and the names stay.

## Authority: what the human agreed to

Neo may add work without a card, by joining a matter or opening one, only where the human
agreed to the work. `requireAcceptedAsk` (`lib/neo/proposal.ts`) is not that proof: it only refuses known
pending cases. A session relay opens a tracked matter before its question is answered
(`lib/neo/service.ts`), and the gate then passes any button answer to that question, a
decline included.

So a matter is **agreed** only when it is owned by the caller's session, is not dropped,
still passes `requireAcceptedAsk`, and one of these is recorded:

- its origin message is a consumed human input in Neo's session (`receivedNeoHumanInput`,
  `lib/neo/human-input.ts`);
- a proposal for it was answered yes by button: the attached proposal card from before the
  upgrade (`proposalQuestionId`), or the `neo_matter_proposals` row whose `matter_id` is this
  matter;
- the human tapped Track on a session (`neo.session.track`, `human_only`): its origin starts
  `neo-track:`, does not end `:relay-pending`, and none of its questions has cause
  `relay-session-proposal`. A relay shares the prefix but always has that question once its
  suffix is gone (`touchMatter` strips it when the question is written,
  `storage/repositories/neo-matter-repository.ts`), and is dropped if the question fails;
- placement opened it (`origin_message_id` `todo:<id>`, which only placement writes, and only
  from a step of an agreed matter).

Everything else is not agreed, such as relay-tracked matters whatever the answer,
session-request matters, and a link to a goal: Neo can create a goal and link a matter to it
itself (`goal.session.create`, `lib/goals/session-goal-operations.ts`). Goal steps keep their
own path through the goal sink. The one rule serves both uses: a join needs its destination
matter agreed, and opening needs every prerequisite's matter agreed. Standalone proposals make the second
case the only way Neo's own ideas become a matter, so no chain walk is needed. Dropping a
matter later does not take back a follow-up matter already opened; the human drops that one
too.

## What the daemon cannot check: scope

`after` records order, not scope. The daemon cannot tell whether a follower is a fix or next
slice of the agreed work or a new direction: after an approved docs step finishes, Neo could
name it and open a matter for an unrelated feature, or join a live step's matter with
unrelated work. This design does not stop that. It stops something narrower: parking work in
any approved matter by id, and opening work from steps the human never agreed to.

Scope is Neo's rule, from the human's saved rule: follow-up fixes and next slices start
directly; new directions and new projects wait for the human. So Neo names in `after` only
the step a follower fixes or continues, and proposes anything else with `neo.matter.propose`.
The prompts say so (below).

The human sees every such follower: an opened matter is its own card at once, titled by the
todo, with a request line naming the steps it follows; a join shows in that matter's list.
"Drop this matter" (`neo.matter.settle`) stops it: `settleMatter` marks its unfinished
steps removed.

Hard limit, for the human's sign-off only, not in this design: a follow-up matter opened
without a card could be capped at one per agreed matter per day, with more needing a
proposal.

## The decision

One pure function, `planNeoTodoPlacement(request, facts, now)`, returns `join <matterId>`,
`open`, or `refuse <reason>`. It runs only for `neo.todo.add` from Neo's own session
(`role: 'neo'`, no `input`) and for `neo.matter.propose` todos into an existing cardless
matter from Neo. Everything else keeps its path:

| Caller                                                   | Path                                  |
| -------------------------------------------------------- | ------------------------------------- |
| any caller with `input`                                  | unchanged: `planNeoInputMatter`       |
| goal sink (`source: 'internal'`, `lib/neo/goal-sink.ts`) | unchanged: the goal's matter          |
| Neo, no `input`                                          | placement                             |
| `neo.matter.propose` todos from another role             | refuse `not_owned`                    |
| anything else with no `input`, such as a local RPC call  | refuse `input_required` (a narrowing) |

A step is **live** when its matter is open and the step is unfinished, finished within the
last 24 hours, a `produces_follow_up` todo with no successor yet, a done implementation-scoped
plan todo with no step after it yet (`neoPlanRefusal`, `lib/neo/todo-follow-up.ts`, keeps its
matter from settling until one follows), or the done plan todo of a matter with a source plan
(`lib/neo/source-plan.ts` requires later todos to name it). These stay live past 24 hours, so
their next step always joins their matter. A step
**ran** when it is `done` and has `started_at`, or has no target.

Rows apply in order; the first match wins.

| Case                                                                  | Result                                                          |
| --------------------------------------------------------------------- | --------------------------------------------------------------- |
| `after` names an unknown, removed or repeated todo                    | refuse, as today (`neoTodoAfterRefusal`)                        |
| the named matter, or a prerequisite's matter, has another owner       | refuse `not_owned`                                              |
| `askId` given, no step of it is `done`, `after` empty or inside it    | join                                                            |
| `askId` given, every live prerequisite is in it and at least one is   | join                                                            |
| `askId` given, otherwise                                              | refuse `not_in_matter`: name the step it continues, or omit it  |
| no `askId`, empty `after`                                             | refuse `proposal_required`: use `neo.matter.propose`            |
| no `askId`, all live prerequisites in one matter and at least one     | join that matter                                                |
| no `askId`, live prerequisites in more than one matter                | refuse `after_spans_matters`                                    |
| no `askId`, none live, prerequisites in more than one project         | refuse `after_spans_projects`                                   |
| no `askId`, none live, every prerequisite ran, its matter agreed      | open, or join by the origin key below                           |
| no `askId`, none live, otherwise                                      | refuse `not_authorized`                                         |
| the result is open and the draft has `desktopApps`                    | refuse `proposal_required`: desktop apps need a card            |

Every join, from any row or by the origin or matter key below, needs its matter agreed;
otherwise it refuses `not_authorized`. A join is then checked by every refusal that runs today, in today's order
(`source_plan_fixed`, `requireNeoTodoAddAsk`, `requireAcceptedAsk`, desktop scope, pack draft
checks). So placement only picks a matter or refuses; it never admits what the same call with
that `askId` would refuse today.

The first `askId` row keeps today's flow: after a yes or a human message, Neo adds all the
matter's steps before any finishes, even after the runner claimed the first.

### Opening a matter

A matter opened by placement takes the project and topic of its first prerequisite's matter,
the todo's title, a request line naming the steps it follows, and `origin_message_id`
`todo:<id>` of its smallest prerequisite id. A new repository read finds a matter by
`(session_id, origin_message_id)` over every status (the existing `findMatter` skips dropped
and most settled ones):

- an open matter with that origin: join it;
- a settled one: refuse `follow_up_settled`;
- none, but an open matter of this session has the same matter key (`neoMatterKeyRefusal`,
  the check `neo.matter.propose` makes): join that one;
- none: open.

So all followers of one step share one matter, and one pull request never gets two.

Finished prerequisites in other matters are dropped from the draft's `after` after the
original list passed the checks above, since `neoTodoAfterRefusal` reads only the
destination matter. No cross-matter `depends_on` is written; the request line is the link.

### Inside the write

A todo is written by `commitAdd` (`storage/repositories/neo-matter-repository.ts`, which runs
`neoTodoAddWrites` in `storage/repositories/neo-todo-add-write.ts`) or by the
fallback `recordNeoTodo` (`lib/neo/todo-operations.ts`), both reached from
`recordNeoTodoAdmission`. Each runs `planNeoTodoPlacement` again first, on facts read in its
own write, with the original `after`, and reruns `requireAcceptedAsk` on the destination. If
the decision differs from the pipeline's, it refuses `placement_changed` and writes nothing.
The fallback route gets one transaction around the decision, the matter open, the insert and
the bind. Binding and sending use the matter the write returns.

## Prompts

- `root.md` today says "For a plain follow-up to an open matter you own, also pass its
  askId". It changes to: Neo's own follow-up names in `after` only the step it fixes or
  continues; a new direction or project is proposed; `askId` is for a new matter's first
  steps, or with a human message.
- `neo.todo.add.md`: the placement refusals and the new-matter case.
- `neo.matter.propose.md`: propose work that follows no approved step, or needs desktop apps
  or an outside effect.

## Slices

Each is off fresh `dev` and runs `bun run system-map impact --diff`.

1. **Build:** `planNeoTodoPlacement`, its facts type and the origin lookup read, with a table
   test row per row above plus: add, claim, add on one matter; a step finished two days ago;
   the 24-hour boundary; a dropped matter; a legacy matter with an unanswered proposal; a
   relay-tracked matter whose question was accepted and one where it was declined, both for
   opening and for joining while its tracked step is live; a matter linked to a goal Neo
   created, with no other agreement; a matter the human tracked, both joining its live step
   and opening after it; a
   research todo with and without a successor; a done implementation plan with no step,
   three days later; two followers listing the same steps in
   different orders. Nothing calls it.
   Estimate: 3 files, 140 lines, 240 test lines.
2. **Wire the writes:** the decision inside `commitAdd` and `recordNeoTodo`, the origin-keyed
   open, `placement_changed`, and the committed matter returned for binding. Race tests on
   each route: the matter settles, or another follower opens the origin matter, before the
   insert.
   Estimate: 4 files, 120 lines, 200 test lines.
3. **Wire the stage:** placement in `neo.todo.add` before `resolveNeoInputMatter` and in the
   `neo.matter.propose` todo loop; the `Add` refinement that needs `askId` or `input` moves
   into that stage; prompts; verify setup that adds todos by RPC with `askId` and no `input`
   moves to MCP under the fixture's bound Neo session. Parity tests for the input path, the
   goal sink and the propose loop.
   Estimate: 7 files, 90 lines, 180 test lines.

## Acceptance

- Neo adds a todo whose `after` names an unfinished step of matter A: it joins A, no card.
- Neo adds a todo whose only prerequisite finished two days ago: a new matter opens in the
  same project with no card, and its request names that step.
- A second follower of that step joins the same new matter; after it settles, another is
  refused `follow_up_settled`.
- Neo passes `askId` of a matter with a finished step and `after` naming nothing in it:
  refused `not_in_matter`.
- After a yes, Neo adds the matter's steps with `askId` and empty `after`: accepted.
- Empty `after`, no `askId`, no `input`: refused `proposal_required`.
- A prerequisite in a dropped matter, in a legacy matter with an unanswered proposal, in a
  matter holding a session-request reply, or in a relay-tracked matter whose question was
  declined (or accepted) by button: refused `not_authorized`.
- While the tracked step of a relay-tracked matter is live, a todo naming it in `after`, or
  passing that matter's `askId`, is refused `not_authorized`; so is a todo whose only agreement
  would be a goal link.
- After the human taps Track on a session, a follow-up fix joins that matter while its step is
  live and opens its own matter after it.
- A follower of an approved docs step that is unrelated work still opens a matter: scope is
  not checked. It shows as its own card, and "Drop this matter" stops it.
- A step with a target that never started cannot open a matter; a done step with no target
  can.
- A follower whose new matter would name a pull request that already has an open matter of
  this session joins that matter.
- Another session's matter or step: refused `not_owned`. A local RPC call with no `input`:
  refused `input_required`.
- The matter settles between the pipeline and the write: nothing is inserted or bound, on
  both routes.
- Three days after an implementation plan todo finished with no step after it, a step with
  that plan in `after` joins the plan's matter, which can then settle done.
- Goal steps still land in the goal's matter.
