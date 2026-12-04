# Matters, and questions that hold no work

Status: proposal, 2026-12-03, revision 2. Design only. Changes `neo-asks-the-human.md`
(where a daemon card lives). Paths without a prefix are under `packages/daemon/src/`.

## Why

**The name steers the model the wrong way.** Neo's container for one piece of work is an
"ask". Neo also asks the human questions. So Neo's tools read `neo.ask.propose`,
`neo.ask.settle` (ask as a noun) next to `neo.question.ask` (ask as a verb), and prompts say
"reuse an open ask for the same matter". Asking the human and opening a piece of work look
like one act.

**Every question must sit in an ask.** `neo_questions.ask_id` is `NOT NULL`, so when the
daemon only wants to ask something, it first opens an ask to hold the card. In two weeks of
real use, 36 of the 287 asks that held a question held no todo; each showed in the human's
list as a piece of work and had to be closed.

## Scope

This design does three things, in the human's order:

1. Questions the daemon opens that hold no work stand alone: rule changes, settings changes
   (including the session-reuse question), Codex setup, and home sync conflicts.
2. Neo and the apps see "matter" instead of "ask".
3. The table and the code say "matter" too.

Two related changes are **not** in this design, because each needs its own admission rules
(review found them):

- Neo's own `neo.question.ask` standing alone when the human message belongs to no matter.
  It shares the input resolver with `neo.todo.add`, so it needs a boundary against work
  admission: a chat answer to a standalone card must not become authority for new work.
- A proposal asked as a question, with its matter created only on the yes. Creating the
  matter later must carry every check `neo.ask.propose` makes today (project and goal,
  duplicate and overlap refusals, source plan, desktop scope, goal requeue) into one guarded
  write at the button.

Both come in a follow-up design once this one lands. Until then they behave as today. The
follow-up keeps the human's rule for chat replies: a reply that clearly answers a card,
including "OK" or "yes", is its answer; only work that moves money, changes an account, or
sends or publishes outside keeps the button.

## 1. Daemon cards that hold no work

### Owner

A question's owner is the Neo session that may answer and act on it. Today it is read
through its ask. A standalone question records it once on itself:

- `neo_questions.ask_id` becomes nullable, and a new `session_id` column holds the owner
  only when `ask_id` is null. A check constraint requires exactly one of the two.
- One repository read, `questionOwner(question)`, returns `ask.session_id` or
  `question.session_id`. Every check that reads a card's owner through its ask today uses
  it instead:
  - intake's chat answer (`lib/neo/intake.ts`, the `neo.message.send` stage), which accepts
    a chat answer only when the card's owner is the receiving Neo session;
  - button delivery (`lib/neo/operations.ts`);
  - rule approval (`storage/repositories/neo-rule-answer.ts`), which joins the ask today
    for the owner and for chat approval provenance;
  - settings approval (`storage/repositories/pack-preference-answer.ts`);
  - the home conflict gate (`lib/neo/home/conflicts.ts`), which also keeps binding the exact
    conflict revisions and file.
- The answer write stays one repository transaction, as today
  (`neo-ask-todo-repository.ts`, `answerQuestion`): the compare-and-set on the open
  question, the recorded answer and its provenance, and the rule or settings change. Only
  its last step changes: with no card ask, there is nothing to settle (`settleCardAsk` is
  removed).

### Lifecycle

| Rule today, through the ask                                     | For a standalone card                                                            |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Snapshot and inbox read questions of open asks                  | also read open standalone questions whose owner is the session                   |
| Replacement requires the same ask                               | requires both cards standalone and the same owner; never across owners or kinds  |
| Retirement requires an open ask; holds are kept                 | requires an open question owned by the caller's session; holds are kept          |
| A card reply publication carries the ask id for dedup           | carries the question id instead; the dedup key stays the conversation and inputs |
| Settlement and stalled-ask queries select questions by `ask_id` | unchanged; a standalone question never holds a matter open                       |

These four cards are opened by the daemon, not as a reply to a human message, so none of
them goes through the input resolver, and none carries todos. A standalone question may not
carry todos: the write refuses a card with a todo list and no ask.

### Where each card changes

Each change is made at its existing call site, inside the pipeline that already owns it
(ADR 0004: no second pipeline for an existing stage):

| Card                           | Call site                                                                                                                                    | Change                                                                                                                                                      |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rule change                    | `lib/neo/rule-questions.ts` pipeline, through `card-ask.ts`                                                                                  | open the card with an owner, no ask; delete `card-ask.ts`                                                                                                   |
| Settings change, session reuse | `lib/neo/preference-questions.ts` pipeline, through `card-ask.ts`; session reuse reaches it from `rpc-handlers/family-operations/drivers.ts` | same                                                                                                                                                        |
| Codex setup                    | `lib/drivers/codex-setup-question.ts`, called from `rpc-handlers/index.ts`                                                                   | open the card with an owner, no ask; drop its settle step. `lib/drivers/codex-setup.ts` keeps polling the recorded answer and applies only the setup choice |
| Home sync conflict             | `reportHomeConflict`, a stage of `neo.home.read` and `neo.home.save`                                                                         | open the card with an owner, no ask                                                                                                                         |

### Paths that keep their ask

Each of these opens or uses an ask on purpose, and stays as it is:

| Path                                                                                                     | Why it keeps an ask                                            |
| -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Goal cards (`lib/neo/goal-sink.ts` card pipeline, `syncGoalCards` from the goal RPC hook)                | the goal's matter is where its steps go through `neo.todo.add` |
| Relay of a tracked worker session (`lib/neo/service.ts`, `neo-session-track-write.ts`, `:relay-pending`) | it adopts a todo before the card, with its own failure cleanup |
| Overdue step cards (`lib/neo/attention/sweep.ts`) and worker-moved-on retirement (`todo-runner.ts`)      | they are about a todo                                          |
| `settleAsk` retiring cards and requeueing goal questions                                                 | it acts on a matter's own cards                                |
| Home confirmation (`lib/neo/home/confirmation.ts`)                                                       | unchanged by this design                                       |
| Proposals and Neo's `neo.question.ask`                                                                   | follow-up design (Scope)                                       |

## 2. Neo and the apps say "matter"

| Today                 | New                  |
| --------------------- | -------------------- |
| ask                   | **matter** (事项)    |
| `neo.ask.<verb>`      | `neo.matter.<verb>`  |
| `askId`, `ask` fields | `matterId`, `matter` |
| todo, question        | unchanged            |

- "Task" is not used: `lib/tasks` already holds the Space task subsystem.
- "Matter" is already used in the code for the same idea: the pack hook `matter`
  (`lib/neo/pack-contract.ts`) returns the duplicate-work key of an ask
  (`neoAskMatterRefusal`). In part 3 that hook becomes `matterKey`, so the noun is free.
- Renamed: operation names, tool input and result fields, tool descriptions, prompts (43
  prompt files mention the noun today) and UI text.

**RPC contract for the old names.** The web app calls `neo.ask.read`, `neo.ask.history`,
`neo.ask.doneTodos`, `neo.ask.search` and `neo.ask.settle`; the relay device allow list
(`lib/operations/invoke.ts`) and discovery (`lib/operations/neo-discovery.ts`) name some of
them; the phone app calls some by name.

- Each old name stays registered as an alias of the new definition: same implementation,
  same policy and roles, same admission. A pure mapping at the definition boundary renames
  `askId` to `matterId` on the way in and `matter` to `ask` on the way out, so an old caller
  gets exactly today's shapes.
- Old names are hidden from Neo's tool list; Neo sees only `neo.matter.*`.
- The relay allow list lists each new name next to its old one, so the device boundary is
  the same for both.
- The web app moves to the new names in the same slice. The old names are deleted only after
  the phone app has moved.

## 3. The table and the code say "matter"

- One migration renames `neo_asks` to `neo_matters` and rebuilds the triggers and indexes
  that name it. Old migrations are not edited.
- The SQL that names the table is in 28 production files, almost all under
  `storage/repositories/`; about 160 test files carry the name in SQL strings or fixtures.
- Types and identifiers (`NeoAsk`, `askId`, `ask_id`) are renamed in the same mechanical
  way; the pack hook becomes `matterKey`.
- No behaviour changes in this part.

## Code that is not a pipeline

`bun run system-map map` lists every `neo.ask.*` and `neo.question.*` operation, and each is
already a superpipe pipeline. These ask or question paths decide or write outside one, and
are not changed by this design; each gets its own issue:

- `lib/neo/request-todo.ts` (`recordNeoRequestTodo`, called from `lib/neo/service.ts`) opens
  an ask and a reply todo for another session's request, inline.
- `settleReadyAsks` (`storage/repositories/neo-ask-settlement.ts`) and `listStalledAsks`
  (`storage/repositories/neo-ask-todo-repository.ts`) choose their candidates in SQL `WHERE`
  clauses: open todos, open non-advisory questions, active goals. The pure checks in
  `neo-ask-settlement.ts` (`requireNeoAskSettlement`, `requireNeoAskTurnedSettle`) run only on
  rows the SQL already chose, and the tests reach those rules through a database. The
  selection rules have no pure function or table test of their own.
- `lib/drivers/codex-setup-question.ts` is a plain object of effects; part 1 changes only
  what it writes.

## Slices

Four slices. Each is off fresh `dev` and runs `bun run system-map impact --diff`. Each is
usable the moment it ships: the web and phone apps keep showing and answering every card,
and Neo keeps working, with nothing waiting on a later slice. A slice larger than about 300
production lines is split only into parts that are each usable on their own.

1. **Standalone daemon cards:** the migration, `questionOwner`, the lifecycle rules, the four
   cards at their call sites, and the web inbox showing a card with no matter;
   `card-ask.ts` and `settleCardAsk` deleted.
   - The phone app decodes a card's `askId` as required today (`HumanQueue`, `Models` in the
     phone app). It ships a build that accepts a card with no matter first; this slice
     merges after that build is in use, so no app ever meets a card it cannot read.
2. **Matter for Neo and the apps:** new operation names with old-name aliases, field mapping,
   prompts, UI text, and the web app's calls. Old callers keep working through the aliases.
3. **Matter in the table and code:** the rename migration and the mechanical rename. No
   behaviour changes, so nothing stops working.
4. **Delete:** the old operation names, after the phone app has moved to the new ones.

The placement design in #12313 is redone after the follow-up design for proposals.

## Acceptance

- A rule change card shows in the inbox with no matter. A button yes applies the rule in the
  same transaction as the answer; no matter is created or closed.
- A chat answer to a standalone rule card from the owning Neo session is accepted with its
  provenance; from another session it is refused, as for a card in a matter today.
- A standalone card cannot be replaced by a card of another owner, nor by a card in a matter.
- Retiring a held standalone card keeps the hold, as today.
- A standalone card with a todo list is refused.
- The Codex setup card stands alone, and a yes still applies the setup.
- A home sync conflict card stands alone and still binds the exact conflict revisions.
- Goal cards, relay cards, overdue cards and proposals still live in their matters.
- Neo's tool list shows `neo.matter.*` and no `neo.ask.*`. An RPC call to `neo.ask.read`,
  from the web or a relay device, gets today's result shape until the Delete slice.
- After part 3, the database has `neo_matters` and no `neo_asks`, and every test passes
  unchanged in behaviour.
