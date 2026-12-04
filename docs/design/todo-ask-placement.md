# Where a Neo todo goes, and when it needs a card

Status: proposal, 2026-12-03, revision 2. Design only. Changes `neo-todo-minimal.md` (how a
todo joins an ask) and the proposal rule in `neo-asks-the-human.md`. Paths without a prefix
are under `packages/daemon/src/lib/neo/`.

## Why

An ask does three jobs at once: approval (the human's yes on its proposal card,
`requireAcceptedAsk` in `proposal.ts`), grouping (one ask is one card in the apps) and
tracking (its todos' states).

Because approval sits on the ask, the cheapest way for Neo to run its own next step is to
put it into an ask the human already approved:

- A new ask needs a human message (`input`) or a proposal card. Without either,
  `resolveNeoInputAsk` refuses `input_required` (`input-ask.ts`).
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

The property this design keeps instead: **placement only narrows what today's admission
accepts, with one exception.** Every todo it puts into an existing ask would be accepted
there today. The one new admission is opening a new ask for a todo that follows work with
affirmative authority (below).

### Who reaches which branch

| Caller and shape                                                                       | Branch                                                       |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Any caller with `input`                                                                | unchanged: `planNeoInputAsk` and its provenance check        |
| Internal goal sink: `source: 'internal'`, `goal_step` check, ask linked to a goal      | unchanged: the goal's ask                                    |
| `neo.ask.propose` draft loop                                                           | unchanged: the ask the proposal opened or reused (see below) |
| `neo.todo.add` from Neo (`role: 'neo'`, `sessionId` = Neo's bound session), no `input` | placement, below                                             |
| Anything else with no `input` (for example a local RPC call, which has no role)        | refuse `input_required`, as today                            |

- The goal sink already calls with `{ source: 'internal', role: 'neo' }` (`goal-sink.ts`), and
  a local RPC caller has no role (`operations/rpc-adapter.ts`), so the branches are told apart
  by recorded caller facts, not by the input shape.
- The proposal draft loop (`ask-record-operations.ts`) is reachable by workers as well as Neo,
  and calls `recordNeoTodoAdmission` for each draft. It gets no placement: its drafts go only
  into the ask that the same call opened or reused, whose proposal card gates them. No draft
  can start until that card is answered yes by button (`requireAcceptedAsk`, which the
  `work.start` path in `rpc-handlers/family-operations/drivers.ts` also applies). That is today's behaviour and stays.
- In `neo.todo.add`, the placement stage runs **before** `resolveNeoInputAsk`, so an
  eligible Neo call is placed instead of being refused `input_required`.

### Facts and ownership

`planNeoTodoPlacement(request, facts, now)` returns `join <askId>`, `open`, or
`refuse <reason>`. It reads only recorded facts:

- the caller's role, source and session;
- the named ask, if any: owner session, status, goal, authority, whether any of its todos
  has started;
- each prerequisite in `after`: its ask's owner session, status, project, topic and
  authority; its state, `finished_at`, `produces_follow_up`, whether it already has a
  successor, and whether it is a session-request reply todo (`named.requestFrom`,
  `request-todo.ts`).

Every ask the decision touches, named or derived from a prerequisite, must be owned by the
caller's session (`ask.sessionId`). Otherwise it refuses `not_owned`, the reason
`planNeoInputAsk` already uses.

### Affirmative authority

`requireAcceptedAsk` only finds vetoes, so it is not enough to let a step authorize new work.
An ask **has authority** only when one of these is recorded:

- its proposal card is answered yes by button;
- it was opened by a human message: its origin message is a consumed human input in Neo's
  bound session (the check `receivedNeoHumanInput` in `human-input.ts` already makes);
- it was opened by this placement, and the step recorded as its origin has authority.

An ask opened by placement records that origin step once, as its `origin_message_id`
`todo:<id>`. The column already names what opened an ask; this adds one more kind of
origin. It also makes the open idempotent: the same follower cannot open two asks. The
chain is finite because each origin step finished before its successor's ask was opened.

A prerequisite **authorizes** when it is not removed or failed, its ask has authority and
passes `requireAcceptedAsk`, and it is not a session-request reply todo. A prerequisite is
**live** when it authorizes, its ask is open, and it is unfinished, finished within the last
24 hours (`finished_at >= now - 24h`), or a `produces_follow_up` todo with no successor yet.

### Placement table (Neo, no `input`)

| Case                                                                             | Result                                                         |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `after` names an unknown or removed todo                                         | refuse, as today (`neoTodoAfterRefusal`)                       |
| the named ask, or a prerequisite's ask, is owned by another session              | refuse `not_owned`                                             |
| `after` names a session-request reply todo                                       | refuse `request_only`: open a proposal to act on a request     |
| `after` names a todo that does not authorize                                     | refuse `not_authorized`                                        |
| `askId` given, ask settled                                                       | refuse `ask_settled`, as today                                 |
| `askId` given, no todo of that ask has started, `after` empty or inside that ask | join (adding a new ask's steps before the first starts)        |
| `askId` given, every live prerequisite is in that ask, and at least one is live  | join                                                           |
| `askId` given, otherwise                                                         | refuse `not_in_ask`: name the step it continues, or omit askId |
| no `askId`, all live prerequisites in one open ask                               | join that ask                                                  |
| no `askId`, live prerequisites in more than one ask                              | refuse `after_spans_asks`                                      |
| no `askId`, prerequisites authorize but none is live, all in one project         | open a new ask                                                 |
| no `askId`, prerequisites in more than one project                               | refuse `after_spans_projects`                                  |
| no `askId`, empty `after`                                                        | refuse `proposal_required`: use `neo.ask.propose`              |
| opening a new ask with `desktopApps`                                             | refuse `proposal_required`: desktop apps need a card           |

Notes:

- The row "no todo of that ask has started" keeps today's flow working: after a proposal's
  yes, or after a human message opens an ask, Neo adds all its steps (root rule "add all ask
  steps as todos before the first starts"). Today `askId` alone joins at any time, so this
  row only narrows. A settled ask is never joined; a step that finished minutes ago in a
  settled ask opens a new ask.
- A new ask opened here gets the project and topic of the first prerequisite's ask, the
  todo's title, its origin step as above, and a request line naming every step it follows.
  Its prerequisites are all finished, so nothing waits on them, and `depends_on` stays
  empty: no cross-ask `depends_on`, so readiness, edit and settlement keep reading one ask
  family as today.
- A finished research todo with no successor stays live, so its follow-ups always join its
  ask and the follow-up check (`todo-follow-up.ts`) needs no reverse lookup.
- No per-todo approval column is read or written. `neo-todo-minimal.md` removes
  `approved_at` and `approval_question_id` (its "What goes away" table and slice 9); that
  removal stands, and nothing here depends on those columns.

### Through the write

The decision is made twice: once in the pipeline to return a clear refusal early, and again
inside the repository write that inserts the todo (`neo-todo-add-write.ts`, run through the
DB gateway), on facts read in that same write. If the facts changed in between (the ask
settled, a prerequisite was removed, the card was answered no), the write refuses with the
new reason and nothing is inserted. Binding and dispatch run only after the committed
write, as today, so they never act on a refused draft.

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

| Rule                                                                                                                        | Added by                                                                 | If dropped                                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| The daemon places Neo's todo from `after`, not from the `askId` Neo passes                                                  | author                                                                   | Neo picks the ask, as today, and can keep stuffing                                                                                  |
| `askId` joins only before the ask's first step starts, or when the todo continues a live step in that ask (`not_in_ask`)    | author                                                                   | Neo can still put any todo into any open ask by id                                                                                  |
| A step is live for 24 hours after it finishes                                                                               | author                                                                   | Every finished step stays joinable forever (stuffing returns), or none is (each follow-up of a just-finished step opens a new card) |
| A finished research todo stays live until it has a successor                                                                | author                                                                   | Its follow-up can land in a new ask, and the research ask can never settle without a cross-ask link                                 |
| A failed step does not authorize new work                                                                                   | author                                                                   | Neo can open a new ask from work that failed                                                                                        |
| Live steps in two asks are refused (`after_spans_asks`)                                                                     | author                                                                   | The daemon must pick one ask by some other rule                                                                                     |
| Steps from two projects are refused (`after_spans_projects`)                                                                | author                                                                   | A new ask must pick one project by some other rule                                                                                  |
| A new ask takes the project and topic of its first step's ask, and its request names the steps it follows                   | author                                                                   | The new ask has no project or topic, and nothing shows where it came from                                                           |
| No cross-ask `depends_on`; the link is the request line only                                                                | author                                                                   | Readiness, edit and settlement must read across asks (a larger change)                                                              |
| A step in an ask the human has not accepted does not authorize (`not_authorized`)                                           | Codex review                                                             | An unanswered or declined proposal could start work through a follow-up                                                             |
| A session-request reply todo does not authorize (`request_only`)                                                            | Codex review                                                             | A request from another session could start work without the human's yes                                                             |
| A new ask that needs desktop apps needs a card                                                                              | Codex review, from the existing rule that a new app needs a new proposal | Neo could use apps on this Mac the human never saw on a card                                                                        |
| Only Neo's own session reaches the placement branch; the goal sink and the input path keep theirs                           | Codex review                                                             | A local call or the goal sink would be placed by rules meant for Neo                                                                |
| Placement runs before `resolveNeoInputAsk`, and again inside the write                                                      | Codex review                                                             | An eligible call is refused early, or a draft is admitted on facts that changed                                                     |
| The proposal draft loop keeps its own branch, gated by its card                                                             | Codex review                                                             | Worker proposals would be placed by Neo's rules                                                                                     |
| Every touched ask must be owned by the caller's session (`not_owned`)                                                       | Codex review                                                             | Neo could join or follow another session's asks                                                                                     |
| A step authorizes only when its ask has affirmative authority: a button yes, a human message, or an origin step that has it | Codex review                                                             | A step in an ask nobody approved could open new work                                                                                |
| A placement-opened ask records its origin step in `origin_message_id` as `todo:<id>`                                        | author                                                                   | Authority could not follow a chain of follow-ups, and one follower could open two asks                                              |
| A live step in a settled ask opens a new ask                                                                                | review bot                                                               | That case has no answer                                                                                                             |

Unchanged from today: empty `after` with no human message needs a proposal; a settled ask
is never joined; work that moves money, changes an account, or sends or publishes outside
needs a proposal (a root prompt rule). An earlier draft added a declared `effects` field;
it is left out, because the caller's own declaration cannot prove an effect is absent.

## Prompts

- `root.md`: Neo's own follow-up work names the step it continues in `after`; `askId` is for
  adding a new ask's steps before the first starts, or with a human follow-up message.
- `neo.todo.add.md`: describe the placement refusals and the new-ask case.
- `neo.ask.propose.md`: remove "Reuse an open ask for the same matter"; propose work that
  follows no approved step, or that needs desktop apps or an outside effect.

## Slices

Each slice is off fresh `dev`, near 300 production lines.

1. **Build:** `planNeoTodoPlacement`, with a table test row for every row above, plus the
   24-hour boundary, a step finished within 24 hours in a settled ask, a mixed live and old
   set, and a research todo with and without a successor.
2. **Wire:** the placement stage in `neo.todo.add` before `resolveNeoInputAsk`, and the
   same decision inside the add write; `todo:<id>` origins on placement-opened asks. Parity
   tests for the input path, the goal sink and the proposal draft loop; an RPC caller test
   for `input_required`; a race test where the ask settles between the two decisions.
   Prompt text.

## Acceptance

- Neo adds a todo whose `after` names an unfinished step of ask A: it joins A, with no card.
- Neo adds a todo whose only prerequisite finished two days ago in a settled ask: a new ask
  opens in the same project, with no card, and its request names that step.
- Neo adds a todo with empty `after` and no `input`: refused `proposal_required`.
- Neo adds a todo whose only prerequisite finished an hour ago in an ask that has since
  settled: a new ask opens.
- Neo passes `askId` for an ask that has started work, with `after` naming nothing in it:
  refused `not_in_ask`.
- After a proposal's yes, Neo adds the ask's steps with `askId` and `after: []`: accepted.
- A todo that follows a session-request reply todo is refused `request_only`.
- A local RPC call with no `input` and no `askId` is refused `input_required`.
- Neo names another session's ask, or a step in it: refused `not_owned`.
- A step in an ask with no button yes, no human origin and no authorized origin step:
  refused `not_authorized`.
- A follow-up of a step in a placement-opened ask, two days later: a new ask opens, because
  the origin chain reaches a button yes or a human message.
- The ask settles between the pipeline check and the write: nothing is inserted.
- Goal steps still land in the goal's ask.
- A research todo's follow-up added days later still joins the research todo's ask.
