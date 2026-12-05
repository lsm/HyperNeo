# Where a Neo todo goes, and when it needs a card

Status: proposal, 2026-12-03, revision 2. Design only. Changes `neo-todo-minimal.md` (rule 2,
how a todo joins an ask, and rule 8, one ask per matter), which carries a `Changed by` note at
each. Paths without a prefix
are under `packages/daemon/src/lib/neo/`; paths starting `lib/` or `storage/` are under
`packages/daemon/src/`.

## Why

An ask does three jobs at once: approval (the human's yes on its proposal card,
`requireAcceptedAsk` in `proposal.ts`), grouping (one ask is one card in the apps) and
tracking (its todos' states).

Because approval sits on the ask, the cheapest way for Neo to run its own next step is to
put it into an ask the human already approved:

- A new ask needs a human message (`input`) or a proposal card. A `neo.todo.add` call with
  neither `askId` nor `input` is refused `invalid_input` by its input schema (`Add` in
  `todo-operations.ts`) before any handler runs.
- With `askId` and no `input`, `resolveNeoInputAsk` returns that ask unchanged, and
  `requireNeoTodoAddAsk` (`todo-add-operation.ts`) only checks that it is open. Nothing checks
  that the todo belongs to that matter.
- The prompts push the same way: "Reuse an open ask for the same matter"
  (`neo.ask.propose`), and "for a plain follow-up to an open ask you own, also pass its askId"
  (`root.md`).

In real use, one ask gathered over 200 todos in four days. About a third named no earlier
step of that ask, and several were work on other parts of the project. Meanwhile proposal
cards are mostly a formality: about 92% of those opened in two weeks were answered yes.

The human wants both: Neo does the obvious next step without asking, and each matter is
its own card.

## Decision

Asks stay flat under their project; `parent_id` is not used. Names stay (ask, todo,
question). The proposal card, its ask-level yes and every current human-decision rule on it
(button-only yes, replacement, retirement, desktop consent) are unchanged. What changes is
one placement decision for todos Neo adds without a human message: the daemon checks which
ask they belong to, and a todo that follows approved work may open its own ask without a
card.

### What this does not change

Approval stays at the ask, as today. There is no todo-specific grant: a yes on a proposal
card covers the steps Neo adds to that ask, exactly as now. An earlier revision of this
design tried a per-todo card and withdrew it; binding a yes to one pending draft, with stale
and edit rules, is a separate design if the human wants it.

Placement only **picks an ask or refuses**. Once it picks an existing ask, every refusal that
runs today still runs on that ask, in today's order: `source_plan_fixed`,
`requireNeoTodoAddAsk` (`ask_settled`), `requireAcceptedAsk` on the destination, the
desktop-app scope and the pack's draft checks. So a join is accepted only if the same call
with that `askId` is accepted today.

**The one widening is deliberate.** A todo that follows finished, authorized work may open a
new ask with no card and no new human message. That is the human's decision of 2026-12-03
("do the obvious next step without asking; one card per matter"). The new ask appears as
its own card at once; no further human action is required. Codex review asked whether this
should need a fresh human touch; that is listed below for the human to veto.

### Who reaches which branch

| Caller and shape                                                                       | Branch                                                                                                                                                                    |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Any caller with `input`                                                                | unchanged: `planNeoInputAsk` and its provenance check                                                                                                                     |
| Internal goal sink: `source: 'internal'`, `goal_step` check, ask linked to a goal      | unchanged: the goal's ask                                                                                                                                                 |
| `neo.todo.add` from Neo (`role: 'neo'`, `sessionId` = Neo's bound session), no `input` | placement                                                                                                                                                                 |
| `neo.ask.propose` with todos, from Neo, into an existing cardless open ask             | placement, with that ask as the named ask                                                                                                                                 |
| `neo.ask.propose` with todos, from any other caller, into an existing cardless ask     | refuse `not_owned`                                                                                                                                                        |
| Anything else with no `input` (for example a local RPC call, which has no role)        | refuse `input_required`; without `askId` today's schema refuses it as `invalid_input`; **a deliberate narrowing** with `askId`, which today joins that ask for any caller |

- The goal sink already calls with `{ source: 'internal', role: 'neo' }` (`goal-sink.ts`), and
  a local RPC caller has no role (`lib/operations/rpc-adapter.ts`), so the branches are told apart
  by recorded caller facts, not by the input shape.
- The draft loop of `neo.ask.propose` (`ask-record-operations.ts`) already refuses todos
  `proposal_todos` when the call opens a proposal, when no ask exists yet, and when the
  existing open ask has a proposal card, whatever its answer. It admits todos only into an
  existing open ask without a proposal card, through the same `recordNeoTodoAdmission`. That
  remaining case is an add into a named ask without a human message, so it gets the same
  placement as `neo.todo.add` with `askId`. The operation is also open to worker roles;
  those callers fail the ownership check. Its own `sourcePlan` comparison (the call repeats
  the ask's current source plan) runs first and is kept; placement on this branch does not
  apply `neo.todo.add`'s rule that a no-input join must omit `sourcePlan`.
- In `neo.todo.add`, the placement stage runs **before** `resolveNeoInputAsk`, so an
  eligible Neo call is placed instead of being refused `input_required`.

### Facts and ownership

`planNeoTodoPlacement(request, facts, now)` returns `join <askId>`, `open`, or
`refuse <reason>`. It reads only recorded facts:

- the caller's role, source and session;
- the named ask, if any: owner session, status, whether any of its todos is `done`. Not
  `finished_at`: removal stamps it too (`todo-removal.ts`), and removing a step that never
  ran must not close the window;
- each prerequisite in `after`: its ask's owner session, status, project, topic and
  authority; its state, `finished_at`, `produces_follow_up`, whether it already has a
  successor, and whether it is a session-request reply todo (`named.requestFrom`,
  `request-todo.ts`);
- for opening a new ask: any existing ask of this session whose origin is the first
  prerequisite (see below).

Every ask the decision touches, named or derived from a prerequisite, must be owned by the
caller's session (`ask.sessionId`). Otherwise it refuses `not_owned`, the reason
`planNeoInputAsk` already uses.

### Authority to open a new ask

Joins need no authority beyond today's destination checks. Opening a new ask does.

A prerequisite **can open** a new ask when all of these hold:

- it ran: its state is `done`, and either `started_at` is set or it has no target. Only
  dispatch stamps `started_at` (`claimStart`, bind, rescue), so a step Neo does itself, with
  no target, never has one; for it, `done` is the record. A todo with a target that was
  marked done without starting (`neo.todo.done` writes `done` and `finished_at` only),
  failed, or closed unverified cannot open one;
- it is not a session-request reply todo;
- its ask is owned by the caller's session, is not dropped, passes `requireAcceptedAsk`,
  and **has authority**. `requireAcceptedAsk` does not read the ask's status, so a dropped
  ask would still pass on its old button yes; a step of a matter the human dropped opens
  nothing, the same as a follower of a dropped origin-keyed ask (`follow_up_settled`).

An ask has authority only when one of these is recorded:

- its proposal card is answered yes by button;
- it was opened by a human message: its origin message is a consumed human input in Neo's
  bound session (the check `receivedNeoHumanInput` in `human-input.ts` already makes);
- it was opened by placement, and its origin step **can open** a new ask by the full rule
  above, applied again at that hop (state, session-request veto, ownership,
  `requireAcceptedAsk` and authority). A lookup of the root grant alone is not enough.

The chain is finite: each origin step finished before the ask that names it was opened.

**Origin key and retries.** An ask opened by placement records `origin_message_id`
`todo:<id>`, where `<id>` is the **predecessor** step: the smallest prerequisite id, so the
key does not depend on the order of `after`. So every follower of the same steps goes to one
ask:

- an open ask with that origin exists: join it;
- a settled ask with that origin exists, done or dropped: refuse `follow_up_settled` (the
  work that followed this step is already settled; name a later step, or propose);
- none, and an open ask of this session has the same matter key: join that ask, then
  today's destination checks. This is the comparison `neo.ask.propose` already makes
  (`neoAskMatterRefusal` in `ask-record-operations.ts`, keys from the packs' `matter`
  hook), so placement never opens a second ask for one pull request or issue, and rule 8
  holds for asks placement opens too. The new ask's matter is read from the title and
  request line it would get;
- none: open one.

The lookup is a new repository read by `(session_id, origin_message_id)` over **every**
status. `findAsk` is not reused: it skips dropped asks and most settled ones, which would
let a follower open a second ask. The lookup and the insert run in the same write (below),
so a retried or concurrent follower cannot open a second ask.

**The draft's `after` when it joins or opens an ask.** The predecessor stays in its original ask.
Placement first validates the **original** `after` as today's check does on its own terms:
a duplicate id refuses `duplicate_dependency`, an unknown or removed id refuses
`dependency_not_found`. Only then, whenever a follower joins any ask (a live join or an
origin-keyed ask) or opens one, does placement rewrite its `after` to drop the finished
prerequisites that sit in other asks, since today's `neoTodoAfterRefusal` reads only the
destination ask's todos and would refuse them; the origin key holds that link, and
nothing waits on a done step. Each add route keeps the original `after` for its own
write-time placement decision, and hands the rewritten list to its dependency writer
(`neoTodoAfterRefusal`, `planNeoTodoDependencies`) only after that decision succeeds. A
write given only the rewritten list could not repeat the original decision.
The admitted join is exactly today's call with that `askId` and the rewritten `after`,
which today accepts or refuses by the same checks. Prerequisites in other asks that are
not done are never dropped; they make the case `not_in_ask` when `askId` is given, else
`after_spans_asks` or `not_authorized`.

A prerequisite is **live** when its ask is open, owned by the caller's session, and the
step is unfinished, finished within the last 24 hours (`finished_at >= now - 24h`), or a
`produces_follow_up` todo with no successor yet, or the done `plan: true` todo of an ask that
carries a source plan (`neoSourcePlanRefusal` in `source-plan.ts` requires every later todo
of that ask to list the plan in `after`, so the plan stays live while its ask is open).

### Placement table (Neo, no `input`)

Rows apply in order and the first match wins. So an empty `after` with no `askId` is
refused `proposal_required` before any liveness or can-open row, which would otherwise
match it vacuously, as today's schema refinement refuses it first. The `desktopApps` row
applies after the table picks opening a new ask.

| Case                                                                             | Result                                                         |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `after` names an unknown or removed todo                                         | refuse, as today (`neoTodoAfterRefusal`)                       |
| the named ask, or a prerequisite's ask, is owned by another session              | refuse `not_owned`                                             |
| `after` names a session-request reply todo                                       | refuse `request_only`: open a proposal to act on a request     |
| `askId` given, no todo of that ask is `done`, `after` empty or inside that ask    | join, then today's destination checks                          |
| `askId` given, every live prerequisite is in that ask, and at least one is live  | join, then today's destination checks                          |
| `askId` given, otherwise                                                         | refuse `not_in_ask`: name the step it continues, or omit askId |
| no `askId`, empty `after`                                                        | refuse `proposal_required`: use `neo.ask.propose`              |
| no `askId`, all live prerequisites in one open ask, and at least one is live     | join that ask, then today's destination checks                 |
| no `askId`, live prerequisites in more than one ask                              | refuse `after_spans_asks`                                      |
| no `askId`, none live, every prerequisite can open, all in one project           | the origin-key rule above: join, refuse or open                |
| no `askId`, none live, some prerequisite cannot open                             | refuse `not_authorized`                                        |
| no `askId`, prerequisites in more than one project                               | refuse `after_spans_projects`                                  |
| opening a new ask with `desktopApps`                                             | refuse `proposal_required`: desktop apps need a card           |

Notes:

- The row "no todo of that ask is `done`" keeps today's flow working: after a proposal's
  yes, or after a human message opens an ask, Neo adds all its steps. The window cannot
  close on a start: an add with a start target awaits `controls.advance()`
  (`todo-operations.ts`, `todo-add-operation.ts`), the runner claims a ready todo at once
  and stamps `started_at` (`claimStart`), and a bind target starts on add. So Neo's second
  independent step, added right after the first, still joins. The window closes when a step
  of the ask is `done`, not on a removal or a failure; after that a new step names the step
  it continues. Today `askId`
  alone joins at any time, so this row only narrows. A settled ask is never joined.
- A new ask opened here gets the project and topic of the canonical predecessor's ask, the
  todo's title, its origin key, and a request line naming every step it follows. Its
  prerequisites are all done, so nothing waits on them, and `depends_on` stays empty: no
  cross-ask `depends_on`, so readiness, edit and settlement keep reading one ask family as
  today.
- A finished research todo with no successor stays live, so its follow-ups always join its
  ask and the follow-up check (`todo-follow-up.ts`) needs no reverse lookup.
- No per-todo approval column is read or written. `neo-todo-minimal.md` removes
  `approved_at` and `approval_question_id` (its "What goes away" table and slice 9); that
  removal stands. Completion is read from `done` plus `started_at` for a todo with a
  target, or from `done` alone for a targetless todo.

### Through the write

A todo is added by one of two routes in `admitNeoTodo` (`todo-add-operation.ts`): the DB
writer (`commitAdd`, `storage/repositories/neo-todo-add-write.ts`) for packs it covers, and the fallback
`recordNeoTodo` (`todo-operations.ts`) for the rest. Both insert, and both can bind the todo
to a worker, which marks it started, before `recordNeoTodoAdmission` sends to that worker.

- Each route runs `planNeoTodoPlacement` again as its first step inside its write, on facts
  read in that write, before it inserts, opens an ask or binds. The writer route already
  runs in one gateway write; the fallback route gets one transaction around the decision,
  the ask open, the insert and the bind mark.
- The pipeline's destination checks (`requireAcceptedAsk`, desktop scope, `source_plan_fixed`)
  ran on the ask the early check chose. The write must use **that same decision**: same
  ask to join, or the same origin key to open. If its own decision differs (another ask,
  open instead of join, or a refusal), it refuses `placement_changed` and changes nothing;
  the caller retries the whole call, which reruns every destination check on the new
  choice. So no destination is ever admitted without its checks.
- Inside the write it also reruns the **full** destination gate on facts read in that
  write: the ask is still open, and `requireAcceptedAsk` passes on the ask's current
  questions and todos. That gate covers more than the proposal card: it also refuses an ask
  whose origin is a pending session relay, an ask with an unanswered or chat-answered
  session-proposal question, and an ask that holds a session-request reply todo. Any refusal
  becomes `placement_changed`.
- This holds for every caller of `recordNeoTodoAdmission`, including the cardless
  `neo.ask.propose` branch.
- The write returns the ask it used. Binding and sending use that committed ask and todo,
  never the pipeline's earlier pick.

### Why Neo gains nothing by stuffing

- Opening a new ask and joining an old one cost the same when the work follows approved work.
- `after` makes a todo wait for that step, so naming an unfinished step only to join its ask
  delays the work.
- Naming only old finished steps opens a new ask.
- Worker reuse does not depend on the ask in the default mode: `chooseReusableWorker`
  (`../drivers/worker-reuse.ts`) reuses any free worker in the same folder and only prefers
  one from the same ask.

A pure function cannot catch a false `after` to a live step of the wrong matter. Such a
todo lands in that step's card, among the steps it claims to follow; nothing else marks it.
The human sees it there, as with any wrong step today.

In two weeks of real use, todos with prerequisites named a live one almost always: 393 an
unfinished step, 79 a step finished within a day, 3 only older steps.

## Human decisions and everything else

The human decided four things on 2026-12-03:

- Neo does the obvious next step without a card.
- Each matter gets its own card; Neo should not stuff unrelated work into one ask.
- Asks stay flat: no parent or child asks.
- The names stay.

Following from the first two, a new ask that follows approved, finished work in the same
project needs no card, even when that work finished days ago. This widens what one yes
covers.

Every other rule below was not asked for by the human. Each says who added it, and what
happens if the human drops it. Any of them can be vetoed.

| Rule                                                                                                                                                                                                                | Added by                                                                 | If dropped                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| The daemon places Neo's todo from `after`, not from the `askId` Neo passes                                                                                                                                          | author                                                                   | Neo picks the ask, as today, and can keep stuffing                                                                                  |
| `askId` joins only before the ask's first step finishes, or when the todo continues a live step in that ask (`not_in_ask`)                                                                                            | author                                                                   | Neo can still put any todo into any open ask by id                                                                                  |
| A step is live for 24 hours after it finishes                                                                                                                                                                       | author                                                                   | Every finished step stays joinable forever (stuffing returns), or none is (each follow-up of a just-finished step opens a new card) |
| A finished research todo stays live until it has a successor                                                                                                                                                        | author                                                                   | Its follow-up can land in a new ask, and the research ask can never settle without a cross-ask link                                 |
| Only a step that ran (`done`, with `started_at` set or no target) can open a new ask                                                                                                                                | author, tightened by Codex review                                        | Work that never ran, or failed, could open new work                                                                                 |
| Live steps in two asks are refused (`after_spans_asks`)                                                                                                                                                             | author                                                                   | The daemon must pick one ask by some other rule                                                                                     |
| Steps from two projects are refused (`after_spans_projects`)                                                                                                                                                        | author                                                                   | A new ask must pick one project by some other rule                                                                                  |
| A new ask takes the project and topic of its first step's ask, and its request names the steps it follows                                                                                                           | author                                                                   | The new ask has no project or topic, and nothing shows where it came from                                                           |
| No cross-ask `depends_on`; the link is the request line only                                                                                                                                                        | author                                                                   | Readiness, edit and settlement must read across asks (a larger change)                                                              |
| A step in an ask the human has not accepted does not authorize (`not_authorized`)                                                                                                                                   | Codex review                                                             | An unanswered or declined proposal could start work through a follow-up                                                             |
| A session-request reply todo does not authorize (`request_only`)                                                                                                                                                    | Codex review                                                             | A request from another session could start work without the human's yes                                                             |
| A new ask that needs desktop apps needs a card                                                                                                                                                                      | Codex review, from the existing rule that a new app needs a new proposal | Neo could use apps on this Mac the human never saw on a card                                                                        |
| Only Neo's own session reaches the placement branch; the goal sink and the input path keep theirs                                                                                                                   | Codex review                                                             | A local call or the goal sink would be placed by rules meant for Neo                                                                |
| Placement runs before `resolveNeoInputAsk`, and again inside the write                                                                                                                                              | Codex review                                                             | An eligible call is refused early, or a draft is admitted on facts that changed                                                     |
| `neo.ask.propose` todos into an existing cardless ask get the same placement; other callers are refused                                                                                                             | Codex review                                                             | Neo, or a worker, could add to any cardless ask through the proposal tool                                                           |
| Every touched ask must be owned by the caller's session (`not_owned`)                                                                                                                                               | Codex review                                                             | Neo could join or follow another session's asks                                                                                     |
| Opening a new ask needs affirmative authority at every hop: a button yes, a human message, or an origin step that passes the full rule again                                                                        | Codex review                                                             | A step in an ask nobody approved could open new work                                                                                |
| A placement-opened ask records its predecessor step in `origin_message_id` as `todo:<id>`; followers of one step share one ask                                                                                      | author                                                                   | Authority could not follow a chain, and one step could fan out into many asks                                                       |
| A follower of a step whose follow-up ask already settled is refused (`follow_up_settled`)                                                                                                                           | author, from Codex's retry finding                                       | A retry after settlement opens a second ask for the same step                                                                       |
| Both add routes decide again inside their write on the original `after`, rerun the full `requireAcceptedAsk` on the destination, refuse `placement_changed` if anything differs, and binding uses the committed ask | Codex review                                                             | A draft could bind and start in an ask whose checks never ran or no longer pass                                                     |
| A follower's finished prerequisites in other asks are dropped from its `after`, after the original list passes today's duplicate and existence checks                                                               | author, from Codex's dependency findings                                 | The second follower of a step can never join the ask the first one opened                                                           |
| The origin lookup reads every ask status, not `findAsk`                                                                                                                                                             | Codex review                                                             | A follower could open a second ask after the first was dropped or settled                                                           |
| Joins keep every refusal that runs today (`source_plan_fixed`, destination acceptance)                                                                                                                              | Codex review                                                             | Placement could admit a join today's checks refuse                                                                                  |
| **Disputed by Codex review:** a new ask from finished work needs no fresh human action                                                                                                                              | human decision, kept                                                     | Each such follow-up would need a card or a reply, as today                                                                          |
| A recently finished step in a done ask opens a new ask                                                                                                                                                           | review bot                                                               | That case has no answer                                                                                                             |

Unchanged from today: empty `after` with no human message needs a proposal; a settled ask
is never joined; work that moves money, changes an account, or sends or publishes outside
needs a proposal (a root prompt rule). An earlier draft added a declared `effects` field;
it is left out, because the caller's own declaration cannot prove an effect is absent.

## Prompts

- `root.md`: Neo's own follow-up work names the step it continues in `after`; `askId` is for
  adding a new ask's steps before the first finishes, or with a human follow-up message.
- `neo.todo.add.md`: describe the placement refusals and the new-ask case.
- `neo.ask.propose.md`: remove "Reuse an open ask for the same matter"; propose work that
  follows no approved step, or that needs desktop apps or an outside effect.

## Slices

Each slice is off fresh `dev`, near 300 production lines.

1. **Build:** `planNeoTodoPlacement`, with a table test row for every row above, plus an
   add, claim, add sequence on one ask, an add after removing an unstarted step, an `after`
   whose only step finished two days ago in an open ask, a prerequisite in a dropped ask, an open ask
   of the same matter, the
   24-hour boundary, a step finished within 24 hours in a done ask, a mixed live and old
   set, and a research todo with and without a successor.
2. **Wire:** the decision inside both add routes, the origin-key lookup and insert, and the
   committed ask returned for binding. Race tests where the ask settles before the insert,
   on each route; a retried follower.
3. **Wire:** the placement stage in `neo.todo.add` before `resolveNeoInputAsk` and in the
   `neo.ask.propose` todo branch. The `Add` schema's refinement that requires `askId` or
   `input` moves into that stage: a Neo call with neither reaches placement, and any other
   caller with neither is refused `input_required` there. Parity tests for the input path, the goal sink and the
   proposal draft loop; an RPC caller test for `input_required`; a worker proposal test for
   `not_owned`. Prompt text. In the same slice, migrate verify setup calls that add todos
   through RPC with `askId` and no `input` to MCP under the fixture's bound Neo session.
   Use the bound-session pattern in `.claude/skills/verify/todo-bind-running.ts`. Seed the
   intended prerequisites for adds to an ask with a finished step and keep a role-less RPC refusal proof.

## Acceptance

- Neo adds a todo whose `after` names an unfinished step of ask A: it joins A, with no card.
- Neo adds a todo whose only prerequisite finished two days ago in a done ask: a new ask
  opens in the same project, with no card, and its request names that step.
- Neo adds a todo with empty `after` and no `input`: refused `proposal_required`.
- Neo adds a todo whose only prerequisite finished an hour ago in an ask that has since
  finished as done: a new ask opens.
- Neo passes `askId` for an ask with a finished step, with `after` naming nothing in it:
  refused `not_in_ask`.
- After a proposal's yes, Neo adds the ask's steps with `askId` and `after: []`: accepted,
  including a second independent step added after the runner has already claimed the first.
- A step that finished in an ask the human has since dropped cannot open a new ask: refused
  `not_authorized`.
- A todo that follows a session-request reply todo is refused `request_only`.
- A local RPC call with no `input` and no `askId` is refused `input_required`.
- A local RPC call with `askId` and no `input`, which today joins that ask, is refused
  `input_required` (deliberate narrowing).
- Neo names another session's ask, or a step in it: refused `not_owned`.
- A step in an ask with no button yes, no human origin and no authorized origin step:
  refused `not_authorized`.
- A follow-up of a step in a placement-opened ask, two days later: a new ask opens, because
  the origin chain reaches a button yes or a human message.
- The ask settles between the pipeline check and the write: nothing is inserted.
- A follower of a finished step whose new ask would name a pull request that already has an
  open ask of this session joins that ask instead of opening a second one.
- A second follower of the same finished step joins the ask the first one opened; after that
  ask settles, a further follower is refused `follow_up_settled`.
- A prerequisite with a target that never started, failed or closed unverified cannot open
  a new ask: refused `not_authorized`. A finished step Neo did itself, with no target, can.
- Two followers whose `after` lists the same two steps in different orders join one ask.
- A follower naming a live step in ask A and a done step in ask B joins A with the B step
  dropped from its `after`.
- Two days after its plan todo finished, a step added to an open source-plan ask with the plan
  in `after` joins that ask.
- An origin chain whose middle step is a session-request reply todo gives no authority.
- A worker calls `neo.ask.propose` with todos for a cardless ask: refused `not_owned`.
- Neo names an ask with a source plan and passes `sourcePlan`: refused `source_plan_fixed`,
  as today.
- On the fallback add route, the ask settles before the insert: nothing is inserted or
  bound.
- A todo with a target that `neo.todo.done` marked done without ever starting cannot open
  a new ask, including as a middle hop of an origin chain: refused `not_authorized`.
- The second follower of a step, whose `after` names that step in the original ask, joins
  the origin-keyed ask on both add routes, with `after` rewritten.
- After the origin-keyed ask is dropped, a follower is refused `follow_up_settled`.
- The early check picks ask A; before the write, a new origin-keyed ask makes the write
  pick ask B: refused `placement_changed`, nothing inserted.
- A Neo `neo.ask.propose` call into a cardless ask repeats its source plan: accepted, as
  today.
- A follower with `after: [P, P]` is refused `duplicate_dependency`, as today, before any
  rewrite.
- Between the early check and the write, the destination gains a session-request reply todo
  or a pending session-relay question: refused `placement_changed` on both add routes and
  on the cardless `neo.ask.propose` branch.
- Goal steps still land in the goal's ask.
- A research todo's follow-up added days later still joins the research todo's ask.
