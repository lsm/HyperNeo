# Matters and standalone questions

Status: proposal, 2026-12-03. Design only. Changes `neo-asks-the-human.md` (where a card
lives) and `neo-todo-minimal.md` (a proposal opens no ask before its yes). Paths without a
prefix are under `packages/daemon/src/`.

## Why

**The name steers the model the wrong way.** Neo's container for one piece of work is an
"ask". Neo also asks the human questions. So Neo's tools read `neo.ask.propose`,
`neo.ask.settle` (ask as a noun) next to `neo.question.ask` (ask as a verb), and prompts say
"reuse an open ask for the same matter". Asking the human and opening a piece of work look
like one act.

**Every question must sit in an ask.** `neo_questions.ask_id` is `NOT NULL`. When the daemon
or Neo only wants to ask something, it first opens an ask to hold the card:

- rule and settings change cards each open an ask (`lib/neo/card-ask.ts`);
- the Codex setup question opens one (`lib/drivers/codex-setup-question.ts`);
- a home sync conflict opens one (`lib/neo/home/conflicts.ts`);
- `neo.question.ask` with a human message opens one through `resolveNeoInputAsk`;
- `neo.ask.propose` opens the ask first and puts the proposal card in it; a no drops it.

In two weeks of real use, 36 of the 287 asks that held a question held no todo at all.
Each showed in the list as a piece of work, and each had to be closed.

## Decision

### Names

| Today                 | New                        | Seen by         |
| --------------------- | -------------------------- | --------------- |
| ask                   | **matter** (事项)          | Neo, apps, docs |
| `neo.ask.<verb>`      | `neo.matter.<verb>`        | Neo, apps       |
| `askId` in tool input | `matterId`                 | Neo             |
| todo                  | todo (待办), unchanged     |                 |
| question              | question (问题), unchanged |                 |

- "Task" is not used: `lib/tasks` already holds the Space task subsystem, and a task is too
  heavy a word for small everyday matters.
- `matter` appears in the code only in prose today, so it collides with nothing.
- Only what Neo and the apps see is renamed: operation names, tool input fields, tool
  descriptions, prompts and UI text. Table names (`neo_asks`), column names, types and
  internal identifiers stay. Renaming them is a separate mechanical change and is not
  needed for this design.
- The web app calls `neo.ask.read`, `neo.ask.history`, `neo.ask.doneTodos`,
  `neo.ask.search` and `neo.ask.settle` by name, the relay device allow list in
  `lib/operations/invoke.ts` and the discovery list in `lib/operations/neo-discovery.ts` name
  some of them, and other clients may too. Each renamed
  operation keeps its old name as a second definition for RPC callers only, not offered to
  Neo, until the clients move. A Delete slice removes the old names.

### A question may stand alone

`neo_questions.ask_id` becomes nullable. A question belongs to a matter only when it is
about that matter's work.

| Question                                                                                      | Matter                |
| --------------------------------------------------------------------------------------------- | --------------------- |
| About a todo or the matter's work (worker blocked, plan sign-off, goal confirm, overdue step) | that matter           |
| Rule or settings change, Codex setup, home sync conflict                                      | none                  |
| `neo.question.ask` replying to a human message that belongs to a matter                       | that matter, as today |
| `neo.question.ask` replying to a human message that belongs to no matter                      | none                  |
| A proposal                                                                                    | none until the yes    |

- **Where it shows.** A standalone question shows in the human's waiting list (the inbox)
  by itself. A matter shows only its own questions.
- **Who gets the answer.** A standalone question's answer goes to Neo, or to the pipeline
  that opened it (a rule or settings change applies itself, as today). A matter question's
  answer is delivered as today (`lib/neo/question-answer-delivery.ts`).
- **Settlement.** Unchanged. The settle and stalled-ask queries already select questions by
  `ask_id`; a standalone question has none, so it never holds a matter open.

### A proposal is a question; the matter starts at yes

- `neo.matter.propose` opens a standalone question. The matter it would create (title,
  request, topic, project, source plan, desktop apps) is stored once on that question, in
  one new JSON column.
- **Yes by button:** one write creates the matter from that draft and links the question to
  it (`ask_id` set). Neo then adds the steps, as today.
- **No:** the question is answered no. Nothing else is created; no dropped matter is left.
- Every current rule on the proposal card stays: yes only by button, replacement,
  retirement, chat replies, desktop consent.
- `requireAcceptedAsk` keeps its session-relay and request vetoes. Its pending-proposal
  branch has nothing left to guard for new matters, because a matter from a proposal exists
  only after the yes; it stays for matters opened before this change.

## Code that is not a pipeline

`bun run system-map map` lists every `neo.ask.*` and `neo.question.*` operation. Each is a
superpipe pipeline already (`lib/neo/ask-record-operations.ts`, `question-operations.ts`,
`ask-entries.ts`, `card-search-operation.ts`, `operations.ts`). The paths below open asks
or questions, or decide about them, outside any pipeline:

| Path                                                                                   | What it does outside a pipeline                                                    | Here                                                                          |
| -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `lib/drivers/codex-setup-question.ts`                                                  | opens an ask and a card, settles the ask done or dropped from the answer, inline   | rewritten as a standalone-question pipeline                                   |
| `lib/neo/home/conflicts.ts` (`reportHomeConflict`)                                     | opens an ask and a card inline                                                     | rewritten as a standalone-question pipeline                                   |
| `lib/neo/card-ask.ts` (`openCardOnOwnAsk`)                                             | opens an ask only to hold a rule or settings card                                  | deleted; those cards stand alone                                              |
| `storage/repositories/neo-ask-todo-repository.ts` (`answerQuestion`)                   | applies rule and settings answers and settles the card's ask inside the repository | the settle step goes with the card ask; applying moves to the answer pipeline |
| `lib/neo/request-todo.ts` (`recordNeoRequestTodo`, from `lib/neo/service.ts`)          | opens an ask and a reply todo for another session's request, inline                | not changed here; own issue                                                   |
| `storage/repositories/neo-ask-settlement.ts` (`settleReadyAsks`) and `listStalledAsks` | what blocks settlement is written in SQL, with no pure function or table test      | not changed here; own issue                                                   |

The first four change anyway, so each is rebuilt as one pipeline with a pure decision and
table tests (ADR 0004). The last two are listed for their own issues, so this design stays
small.

## Slices

Each slice is off fresh `dev`, near 300 production lines, and runs
`bun run system-map impact --diff`.

1. **Build:** the migration making `neo_questions.ask_id` nullable and adding the proposal
   draft column; repository reads that accept a question without an ask.
2. **Wire:** rule, settings, Codex setup and home conflict cards stand alone, each as a
   pipeline; delete `card-ask.ts` and the repository's card-ask settle.
3. **Wire:** `neo.question.ask` opens a standalone question when the human message belongs
   to no matter.
4. **Wire:** proposals: a standalone question with a draft; the yes creates the matter.
5. **Wire:** web inbox and matter views show standalone questions.
6. **Wire:** rename operations, tool input fields and descriptions to `matter`, keeping old
   operation names for RPC callers; update the relay allow list.
7. **Wire:** prompts and UI text say matter (43 prompt files mention the noun today).
8. **Delete:** the old `neo.ask.*` names, after the clients move.

The placement design in #12313 is redone on top of slice 4.

## Acceptance

- A rule change card shows in the inbox with no matter; answering it applies the rule, and
  no matter is created or closed.
- `neo.question.ask` for a human message that belongs to no matter creates no matter.
- A proposal answered no leaves no matter. A proposal answered yes by button creates one
  matter with the proposed title, topic and project, linked to the question.
- A chat "yes" to a proposal does not create the matter, as today.
- A question about a todo still sits in that todo's matter and is delivered as today.
- Neo's tool list shows `neo.matter.*` and no `neo.ask.*`; a client calling `neo.ask.read`
  over RPC still gets the same result until the Delete slice.
- An open standalone question never keeps a matter from settling.
