# Matters: what holds Neo's work

Status: proposal, 2026-12-03, revision 7. Design only. Changes `neo-asks-the-human.md`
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
follow-up keeps a proposal button-only: the human approves it with the button, and a quoted
chat reply asks for changes, after which the worker updates the proposal and it waits for
the button again.

## 1. Daemon cards that hold no work

### Owner

A question's owner is the Neo session that may answer and act on it. Today it is read
through its ask. A standalone question records it once on itself:

- `neo_questions.ask_id` becomes nullable, and a new `session_id` column holds the owner
  only when `ask_id` is null. A check constraint requires exactly one of the two.
- One repository read, `questionOwner(question)`, returns `ask.session_id` or
  `question.session_id`. Every check that reads a card's owner through its ask today uses
  it instead:
  - the chat answer, `neo.question.recordReply` of
    [card-free-reply.md](card-free-reply.md), whose first gate is that the caller is the
    Neo session that owns the card. That design deletes intake's chat answer
    (`recordNeoReplyAnswer`), and slice 1 merges after it is built, so this gate is the
    only chat answer path to change;
  - intake's reply envelope (`neoIntakeMessage` in `lib/neo/intake.ts`), which adds the
    card's quote only when the card's owner is the receiving Neo session, so a chat reply
    to a standalone card still carries the card text;
  - the button receipt (`requireNeoQuestionAnswered` in `lib/neo/question-operations.ts`),
    which today re-reads the ask after the answer commits and returns `question_closed`
    when there is none. It takes the written card and its resolved owner instead, in the
    same local-human-only answer pipeline with the same compare-and-set, so a recorded
    answer is never reported as closed. The card in the result (`QuestionResult`, whose
    `NeoQuestionSchema` requires a string `askId` today) becomes a union: the attached card
    exactly as today, or a standalone card with no `askId` and its owner `sessionId`. The
    same union serves the answer, hold and retire results, so a standalone receipt passes
    result validation;
  - button delivery to Neo (`lib/neo/operations.ts`);
  - rule approval (`storage/repositories/neo-rule-answer.ts`), which joins the ask today
    for the owner and for chat approval provenance;
  - the home conflict gate (`requireHomeChoice`, `lib/neo/home/conflicts.ts`), which keeps
    binding the exact conflict revisions and file.
- Settings approval (`storage/repositories/pack-preference-answer.ts`) has no owner check to
  move: it checks the recorded choice, provenance and immutable text, and that predicate
  stays as it is.
- The answer write stays one repository transaction (`answerQuestion` in
  `neo-ask-todo-repository.ts`): the compare-and-set on the open question, the recorded
  answer and its provenance, and the rule or settings change. For a standalone card there is
  no ask to settle.

### A chat reply to a standalone card opens no work

Intake records a chat reply to a card as a human message, and a later `neo.todo.add` with
that message as `input` resolves an ask from it (`planNeoInputAsk`, `lib/neo/input-ask.ts`).
Today the reply resolves to the card's settled ask and is refused. With no ask, it would fall
into the unowned-input path and could open or bind a matter.

`planNeoInputAsk` gets one more fact, whether the input replies to a standalone card, and
refuses it first, before any claim or bind: `card_reply: this message answered a card; it
opens no work.` The chat answer itself is recorded as today.

### Lifecycle

| Rule today, through the ask                                     | For a standalone card                                                               |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Snapshot and inbox show questions inside ask entries            | a new standalone card entry in `humanQueue` and the snapshot, with no `askId`       |
| Replacement requires the same ask                               | requires both cards standalone and the same owner; never across owners or kinds     |
| Retirement requires an open ask; holds are kept                 | requires an open question owned by the caller's session; holds are kept             |
| Settlement and stalled-ask queries select questions by `ask_id` | unchanged; a standalone question never holds a matter open                          |
| The search trigger copies `ask_id` into a `NOT NULL` column     | the slice 1 migration makes that column nullable and recreates the question trigger |

- The snapshot lists every open standalone card, as it lists every open ask, with no filter
  by caller, so its project-keyed RPC cache stays correct.
- Card reply publications are not changed: the four cards are opened by the daemon, not as
  replies, and conversational publications keep their matter-keyed grouping.
- A standalone write refuses a `todoId` and a nonempty `todos` list.
- Search: `neo.ask.search` keeps today's shape by leaving standalone hits out, filtered in
  its SQL (`ask_id IS NOT NULL`) before pagination. A standalone card becomes searchable in
  slice 2, where `neo.matter.search` returns a hit keyed either by `matterId` or, for a
  standalone card, by `questionId` alone. Search keeps indexing a card after it is answered
  or retired, so a hit may be closed, or close between search and selection. The web search,
  which moves to `neo.matter.search` in that slice, opens a standalone hit by reading it with
  `neo.question.get`, which reads a card by id whatever its matter and state. Its result
  stays exactly as today for every card: a narrow projection with no `askId`, carrying the
  state, answer and retirement reason, so it serves a standalone card with no new field and
  is not the receipt union of part 1. An open card opens in the inbox; a closed one shows
  read-only with its answer or retirement.

### Cards already open at the upgrade

Rule and settings retries reuse a recorded question id, and Codex setup reuses its open
question. Those rows keep their ask: `settleCardAsk` and the Codex settle step stay for a
card that has an ask, and only new cards stand alone. Removing them waits until no attached
card of these kinds is open.

### Where each card changes

Each change is made at its existing call site, inside the pipeline that already owns it
(ADR 0004: no second pipeline for an existing stage):

| Card                           | Call site                                                                                                                                        | Change                                                                                                     |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Rule change                    | `lib/neo/rule-questions.ts` pipeline, through `card-ask.ts`                                                                                      | a new card opens with an owner, no ask                                                                     |
| Settings change, session reuse | `lib/neo/preference-questions.ts` pipeline, through `card-ask.ts`; session reuse reaches it from `lib/rpc-handlers/family-operations/drivers.ts` | same                                                                                                       |
| Codex setup                    | `lib/drivers/codex-setup-question.ts`, called from `lib/rpc-handlers/index.ts`                                                                   | a new card opens with an owner, no ask. `lib/drivers/codex-setup.ts` keeps polling the answer and applying |
| Home sync conflict             | `reportHomeConflict`, a stage of `neo.home.read` and `neo.home.save`                                                                             | opens with an owner, no ask; `requireHomeChoice` reads `questionOwner`                                     |

The button-only rule in [card-free-reply.md](card-free-reply.md) (#12271) recognises a Codex setup card by its
ask id, `neoDerivedId('codex-setup:' + question.id)`. A standalone Codex setup card has no
ask, so it opens with `cause = 'button-only'` (the cause that design adds), and a chat reply
to it is still refused. Rule, settings and home conflict cards are recognised by their own
rows or ids and need no change. #12271 only designs that rule; the daemon does not have it
yet. Slice 1 needs it built first.

### Paths that keep their ask

Each of these opens or uses an ask on purpose, and stays as it is:

| Path                                                                                                                                      | Why it keeps an ask                                            |
| ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Goal cards: `lib/neo/goal-sink.ts` card pipeline, and the goal RPC status callback (`statusChanged` → `syncGoalCards`)                    | the goal's matter is where its steps go through `neo.todo.add` |
| Relay of a tracked worker session (`lib/neo/service.ts`, `neo-session-track-write.ts`, `:relay-pending`)                                  | it adopts a todo before the card, with its own failure cleanup |
| Overdue step cards (`lib/neo/attention/sweep.ts`), and worker follow-up retirement (`completeFollowUp`, `neo-todo-session-repository.ts`) | they are about a todo                                          |
| `settleAsk` retiring cards and requeueing goal questions                                                                                  | it acts on a matter's own cards                                |
| Home confirmation (`lib/neo/home/confirmation.ts`)                                                                                        | unchanged by this design                                       |
| Proposals and Neo's `neo.question.ask`                                                                                                    | follow-up design (Scope)                                       |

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
- Renamed: operation names, tool descriptions, prompts (43 prompt files mention the noun
  today) and UI text.

**RPC contract while the phone moves.**

- `neo.matter.*` take and return `matterId` and `matter`, nested keys included. A pure
  mapping at the definition boundary converts both ways; the implementation is the same.
- Search is the one exception. `neo.ask.search` and `neo.matter.search` share the query but
  not the filter or the result: the old name keeps `ask_id IS NOT NULL` and today's result
  schema (`askId` a required string, `lib/neo/card-search-operation.ts`); the new name has no
  filter and its own result schema, where a hit carries either `matterId` or, for a
  standalone card, `questionId` alone.
- Each old `neo.ask.*` name stays registered with exactly today's input and result shapes,
  the same policy and roles. Old names are RPC-only: admission refuses them for MCP callers
  in invoke, not only in discovery, because MCP invoke resolves any registered name.
- Operations whose names do not change (`neo.snapshot`, `neo.todo.*`, `neo.question.*`) keep
  their payloads for attached cards, `askId` included; a standalone card appears only in the
  union entries of part 1. Renaming those fields is not in this design.
- The relay device allow list (`lib/operations/invoke.ts`) adds only `neo.matter.read` and
  `neo.matter.history`, next to the old read and history, with the same operation gates.
- The web app moves to the new names in the same slice. The old names are deleted only after
  the phone app has moved.

## 3. The table and the code say "matter"

- One migration renames `neo_asks` to `neo_matters`, keeping its foreign keys (from
  `neo_todos` and `neo_questions`), and rebuilds the triggers and indexes that name it. Old
  migrations are not edited.
- The search content keeps its stored `source` value `'ask'`, since rows already hold it.
- The runtime table subscription that names `neo_asks` (`lib/rpc-handlers/index.ts`,
  schedule progress) moves to the new name in the same slice.
- The SQL that names the table is in 28 production files, almost all under
  `storage/repositories/`; about 160 test files carry the name in SQL strings or fixtures.
- Types and identifiers (`NeoAsk`, `askId`, `ask_id`) are renamed in the same mechanical
  way; the pack hook becomes `matterKey`.
- No behaviour changes in this part.

## Code that is not a pipeline

`bun run system-map map` lists every `neo.ask.*` and `neo.question.*` operation, and each is
already a superpipe pipeline. These ask or question paths decide or write outside one, and
are not changed by this design beyond what part 1 says; each gets its own issue:

- `lib/neo/request-todo.ts` (`recordNeoRequestTodo`, called from `lib/neo/service.ts`) opens
  an ask and a reply todo for another session's request, inline.
- `settleReadyAsks` (`storage/repositories/neo-ask-settlement.ts`) and `listStalledAsks`
  (`storage/repositories/neo-ask-todo-repository.ts`) choose their candidates in SQL `WHERE`
  clauses: open todos, open non-advisory questions, active goals. Manual settlement is
  different: `requireNeoAskSettlement` checks a snapshot read by the explicit ask id in its
  commit pipeline. Only the automatic scan and the stalled list decide which matters to look
  at in SQL; `requireNeoAskTurnedSettle` then checks each chosen row. That selection has no
  pure function or table test of its own. Both flows stay as they are.
- `lib/drivers/codex-setup-question.ts` is a plain object of effects; part 1 changes only
  what it writes.
- The goal RPC status callback (`lib/rpc-handlers/family-operations/goals.ts`, `statusChanged`)
  calls `syncGoalCards` imperatively.
- Worker follow-up retirement (`completeFollowUp`,
  `storage/repositories/neo-todo-session-repository.ts`) retires a todo's open cards inline.

## Slices

Four slices. Each is off fresh `dev` and runs `bun run system-map impact --diff`. Each is
usable the moment it ships: the web and phone apps keep showing and answering every card,
and Neo keeps working, with nothing waiting on a later slice. A slice larger than about 300
production lines is split only into parts that are each usable on their own.

1. **Standalone daemon cards:** the migration (owner column, nullable search column and
   question trigger), `questionOwner`, the receipt, the `card_reply` refusal, the lifecycle
   rules, the four cards at their call sites, and the standalone entry in the snapshot and
   the web inbox. Attached cards keep their settlement.
   - The phone app decodes a card's `askId` as required today (`HumanQueue`, `Models` in the
     phone app). It ships a build that accepts a card with no matter first, in the inbox and
     in answer, hold and retire receipts; this slice merges after that build is in use, so
     no app ever meets a card it cannot read.
   - It also merges after the button-only rule designed in #12271 is built and on `dev`:
     the daemon must refuse a chat answer to any card opened with `cause = 'button-only'`.
2. **Matter for Neo and the apps:** new operation names with old-name aliases, field mapping,
   prompts, UI text, and the web app's calls. Old callers keep working through the aliases.
3. **Matter in the table and code:** the rename migration and the mechanical rename. No
   behaviour changes, so nothing stops working.
4. **Delete:** the old operation names, after the phone app has moved to the new ones.

The placement design in #12313 is redone after the follow-up design for proposals.

## Acceptance

- A rule change card shows in the inbox with no matter. A button yes applies the rule in the
  same transaction as the answer; no matter is created or closed.
- The button receipt for a standalone card returns the answer, not `question_closed`.
- A chat reply to a standalone card, passed later as `input` to `neo.todo.add`, is refused
  `card_reply`, with or without `askId` or a source plan.
- A rule or settings retry that reuses an attached card, and a reused Codex setup card, still
  settle their ask when answered.
- A standalone card's answer, hold and retire results pass result validation, and an
  attached card's results are unchanged.
- `neo.ask.search` never returns a standalone card and pages as today; after slice 2,
  `neo.matter.search` finds it by `questionId` and the web search opens it in the inbox.
- A search for the answer text of an answered standalone card returns it, and the web shows
  it read-only with its answer. A card retired between search and selection opens read-only
  as retired, never as an open card.
- All four standalone cards are button-only under card-free-reply.md. A
  `neo.question.recordReply` on a standalone rule card from the owning Neo session reaches
  the button-only gate and is refused `button_required`; from another session it is refused
  at the owner gate first, as for a card in a matter. The card applies only by its button.
- A standalone card cannot be replaced by a card of another owner, nor by a card in a matter.
- Retiring a held standalone card keeps the hold, as today.
- A standalone card with a todo list is refused.
- The standalone Codex setup card refuses a chat answer and applies setup when the human
  presses its setup button.
- A home sync conflict card stands alone and still binds the exact conflict revisions.
- Goal cards, relay cards, overdue cards and proposals still live in their matters.
- Neo's tool list shows `neo.matter.*` and no `neo.ask.*`, and an MCP invoke of an old name
  is refused. Until the Delete slice, `neo.ask.read` and `neo.ask.history` give today's result
  shape to the web and to a relay device; `neo.ask.search` gives it to the web and is
  refused on relay, as today; `neo.snapshot` keeps its relay contract.
- After part 3, the database has `neo_matters` and no `neo_asks`, its foreign keys and
  triggers hold, schedule progress still refreshes on a matter change, and every test passes
  unchanged in behaviour.
