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

### One pure decision at shared admission

`planNeoTodoPlacement(request, facts, now)` returns `join <askId>`, `open`, or `refuse
<reason>`. It runs in `recordNeoTodoAdmission` (`todo-add-operation.ts`), which the `neo.todo.add`
writer and the `neo.ask.propose` draft loop already call, before the todo is written,
approved, bound or dispatched. It reads only recorded facts:

- the caller's role, source and session;
- the named ask, if any: status, goal, whether its proposal was answered yes, whether any of
  its todos has started;
- each prerequisite in `after`: ask, ask status, ask acceptance, state, `finished_at`,
  `produces_follow_up`, whether it already has a successor, and whether it is a
  session-request reply todo (`named.requestFrom`, `request-todo.ts`).

### Who reaches which branch

| Caller and shape                                                                  | Branch                                                |
| --------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Any caller with `input`                                                           | unchanged: `planNeoInputAsk` and its provenance check |
| Internal goal sink: `source: 'internal'`, `goal_step` check, ask linked to a goal | unchanged: the goal's ask                             |
| Neo (`role: 'neo'` from Neo's own session), no `input`                            | the placement table below                             |
| Anything else with no `input` (for example a local RPC call with no role)         | refuse `input_required`, as today                     |

The goal sink already calls with `{ source: 'internal', role: 'neo' }` (`goal-sink.ts`),
and a local RPC caller has no role (`operations/rpc-adapter.ts`), so the branches are told
apart by recorded caller facts, not by the input shape.

### Placement table (Neo, no `input`)

A prerequisite **authorizes** when it is not removed or failed, its ask passes
`requireAcceptedAsk` (a proposal answered yes by button, or an ask opened by a human
message), and it is not a session-request reply todo. The authority is the ask-level grant
that already exists; the ask may be open or settled. A prerequisite is **live** when it
authorizes, its ask is open, and it is unfinished, finished within the last 24 hours
(`finished_at >= now - 24h`), or a `produces_follow_up` todo with no successor yet. A step
finished within 24 hours in a settled ask is therefore not live: it can only open a new
ask.

| Case                                                                             | Result                                                         |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `after` names an unknown or removed todo                                         | refuse, as today (`neoTodoAfterRefusal`)                       |
| `after` names a session-request reply todo                                       | refuse `request_only`: open a proposal to act on a request     |
| `after` names a todo that does not authorize (failed, or its ask not accepted)   | refuse `not_authorized`                                        |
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
  steps as todos before the first starts"). A settled ask is never joined, even when its
  last step finished minutes ago; that case opens a new ask.
- A new ask opened here gets the project and topic of the first prerequisite's ask, the
  todo's title, and a request line naming the steps it follows. Its prerequisites are all
  finished, so nothing is waiting on them, and `depends_on` stays empty. The link is
  recorded once, in that request line; no cross-ask `depends_on`, so readiness, edit and
  settlement keep reading one ask family as today.
- A finished research todo with no successor stays live, so its follow-ups always join its
  ask and the follow-up check (`todo-follow-up.ts`) needs no reverse lookup.
- No per-todo approval column is read or written. `neo-todo-minimal.md` removes
  `approved_at` and `approval_question_id` (its "What goes away" table and slice 9); that
  removal stands, and nothing here depends on those columns.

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

## Human decisions and the author's additions

- **Human decision (2026-12-03):** Neo does the obvious next step without a card, and a
  matter gets its own card. A new ask that follows approved, finished work in the same
  project therefore needs no card, even when that work finished days ago. This widens what
  one yes covers, and is the human's call to veto.
- **Added by the author, not asked for:** the 24-hour live window; failed steps not authorizing; refusing `askId` joins
  that continue nothing in the ask; `after_spans_asks` and `after_spans_projects`. Each can
  be dropped without breaking the rest.
- Not changed: the rule that work moving money, changing an account, or sending or
  publishing outside needs a proposal stays a root prompt rule. An earlier draft added a
  declared `effects` field; a declaration by the caller cannot prove the absence of an
  effect, so it is left out.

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
2. **Wire:** the placement stage in `recordNeoTodoAdmission` for Neo callers without
   `input`, with parity tests for the input path, the goal sink and the proposal draft loop,
   and an RPC caller test for `input_required`. Prompt text.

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
- Goal steps still land in the goal's ask.
- A research todo's follow-up added days later still joins the research todo's ask.
