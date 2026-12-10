# Proposals and Neo's questions without a matter

Status: proposal, 2026-12-09. Design only. Follows up the Scope of
[matters-and-questions.md](matters-and-questions.md), which left these two changes for their own
design. Paths without a prefix are under `packages/daemon/src/`.

## Why

**A proposal opens a matter before the human says yes.** `neo.matter.propose` writes the matter
and its yes/no card in one transaction (`lib/neo/matter-record-operations.ts`, the
`neo.matter.propose` pipeline). Until the human answers, the human's list shows work nobody has
agreed to. A no then settles that matter as dropped (`answerQuestion` in
`storage/repositories/neo-matter-repository.ts`), so every declined idea stays in the history as
dropped work.

**Neo's own question opens a matter too.** `neo.question.ask` with a human message that belongs
to no matter resolves `{ open: true }` in `planNeoInputMatter` (`lib/neo/input-matter.ts`) and
claims a new matter only to hold the card. The human sees a piece of work where Neo only asked
something.

Both should be cards that stand alone, like the daemon cards that part 1 of the matters design
already moved: a matter exists only once there is work the human agreed to.

## Rules this design keeps

- A proposal is answered only by its button. A chat reply to it gets `button_required`
  (`isNeoButtonOnlyCard`, `lib/neo/button-only-card.ts`) and the card stays open. Neo answers
  the words with a changed proposal that replaces the card (new in this design, below), which
  waits for the button again.
- Every check `neo.matter.propose` makes today still runs, and nothing becomes a matter unless
  they all pass at the moment of the yes.
- A chat answer to a standalone card is never authority for new work. `planNeoInputMatter`
  already refuses it first (`card_reply`); that refusal stays.
- `requireAcceptedAsk` (`lib/neo/proposal.ts`) keeps guarding every matter that still has an
  attached proposal card, so proposals open at the upgrade behave as today.

## 1. A proposal is a standalone card

### What propose writes

`neo.matter.propose` without a human message no longer writes a matter. In the same pipeline,
after the same gates, it opens:

- a standalone yes/no card owned by the caller's session (`question.session_id`, no `ask_id`),
  with today's card text, labels and length checks;
- one row in a new table, `neo_matter_proposals`, keyed by the card's id, holding the draft that
  becomes the matter: `project_id`, `goal_id`, `title`, `topic`, `request`, `source_plan`,
  `desktop_apps_json` (already resolved to names, with `seen = 'all'` as today) and
  `matter_id`, null until the yes. Like `neo_rule_proposals`, a trigger makes every column but
  `matter_id` immutable.

Both are one transaction. The card text is not stored twice: the row keeps only what the card
does not.

The result is a union: today's matter receipt, or `{ ok: true, proposal: { questionId } }` with
today's `proposal_card` record. Only Neo's MCP tool calls `neo.matter.propose`, so no app reads
it.

### Checks before the card

Kept from today, in the same order: agent session caller, project, goal, `proposal_todos`
(todos are still refused on a proposal), card text and length, desktop apps. The duplicate
checks read pending proposals as well as open matters:

- Same session, title and goal: an open matter returns it as today; a pending proposal returns
  that card again, so a retry is idempotent.
- `neoMatterKeyRefusal` gets the open matters and the pending proposals of the session. A
  pending proposal for the same key refuses with `ask_open`-style text naming the card.

### The yes

`neo.question.answer` stays the only way to answer (`safetyClass: 'human_only'`), button only. When the
card has a `neo_matter_proposals` row and the answer is yes, the answer write
(`answerQuestion`, one transaction) also:

1. reads the facts again: the project and goal still exist, no open matter or other pending
   proposal of the session has the same title and goal or the same matter key. The card being
   answered is left out of that set;
2. calls one pure decision, `planNeoProposalYes(facts, draft)`, which returns the matter to
   open or a refusal;
3. on a refusal, rolls back: the card stays open, the answer returns
   `proposal_stale: <reason>`, and the app shows it. The human can still press no;
4. otherwise opens the matter from the draft with `origin_message_id` null, writes its id into
   the row's `matter_id`, and queues held goal steps (`queueHeldGoalStepSubmits`) as the attached
   yes does today.

The card stays standalone after the yes; the row links it to its matter. The matter has no
attached proposal card, so `requireAcceptedAsk` passes it: it exists only because the button
said yes.

The note Neo gets for the answer (`neoQuestionAnsweredNote`, `lib/neo/question-operations.ts`)
adds the new matter id and tells Neo to add the todos there with `neo.todo.add`.

### The no

The card is answered no and nothing else is written. No matter exists to drop.

### Recognising a proposal

`isHumanWorkDecision` today recognises a proposal by its derived id
(`proposalQuestionId(askId)`). It also takes a card with a `neo_matter_proposals` row, read
through the store like `hasCardApprovalProposal`. That keeps the new card button-only and keeps
`hasPendingTodoDecision` and the answer delivery treating it as a work decision.

### Replacing a proposal

Today no open button-only card can be replaced: `requireNeoQuestionReplaceable`
(`lib/neo/question-operations.ts`) refuses with `human_decision_required`, and it only knows
cards inside an ask. So today a chat reply asking for changes has nowhere to go.

`neo.matter.propose` takes an optional `replaces`, the id of an open proposal card. It is
allowed only when that card is a standalone proposal owned by the caller's session, so the
replacement is itself a button-only proposal and no human decision is lost. In one transaction
the new card and row are written and the old card is retired with `replaced_by` set to the new
card (`retireQuestion` as today). An answered card, a card of another session or any other
kind of card is refused as today.

Inside that transaction the duplicate checks above leave out the card being replaced, so a
changed proposal may keep its title and key; any other open matter or pending proposal with
the same title or key still returns or refuses as above.

## 2. Neo's own question stands alone

In the `neo.question.ask` pipeline, when `resolveNeoInputMatter` would open a matter
(`{ open: true }`) and the draft carries nothing that needs one, the card opens standalone,
owned by the Neo session, and no matter is claimed. A draft needs a matter when it has a
`todoId`, `todos`, `signoff`, `designScope`, `archive`, `confirm`, `sourceSession` or a non-null
`sourcePlan`; those keep today's path. Inputs that already belong to a matter keep attaching
to it.

The human message stays unbound. The card records the message it served in a new nullable
column, `neo_questions.input_message_id`, set only on these cards.

When the human answers by chat, the reply is still refused as work authority (`card_reply`).
The refusal names the served message: `card_reply: this message answered a card; it opens no
work. Use the input this card served: <id>.` Neo then adds the work with that original
message, which is the human's own request and goes through today's work admission. A button
answer is delivered to Neo as today.

### The reply publication

These cards are conversational replies, so `writeCardReply` still publishes "I replied · View
card", which marks the human message as replied. Today that publication requires the card's
ask ID (`NeoCardReply.askId`, the `cardReply` schema, the repository check and the web parser),
and the web resolves the card through it. A standalone card has none, so:

- `askId` becomes optional in `NeoCardReply`, the `NeoPublicationObject.cardReply` schema and
  the web parser. `writeCardReply` writes it only when the card has an ask.
- The append check accepts a reply without `askId` only when its card has no matter and has a
  session owner; a reply with `askId` keeps today's check.
- Idempotency is unchanged: the publication ID is still derived from the conversation and
  mutation ID, and `cardReplyQuestion` already looks up by mutation ID alone. The fallback match
  in `findCardReply` compares `askId` with `IS`, so a reply without one matches only another
  standalone reply for the same source messages and becomes its revision, as two cards for one
  ask do today.
- Read contract: `neo.question.get` today returns a narrow projection without `replacedBy`,
  `options`, `optionDetails`, `multiple`, `yesLabel` or `noLabel`. Its result adds those six
  read-only fields, so a closed card can be followed and its answer shown with its labels.
- Web: `cardReplyTarget` resolves a reply without `askId` by question ID. An open card comes
  from the snapshot's `standaloneQuestions`; any other card comes from `neo.question.get`,
  cached by question ID. It follows `replacedBy` from card to card, as `currentCardQuestion`
  does, stopping at an open card, a card with no replacement, or an ID already seen, and reads
  each card on the way that it does not hold yet. `neoCardReplyReads` returns those question
  IDs. The line then renders the found card with today's attached-card rules, so a yes/no
  answer shows its custom label and a choice answer its option labels.
- Invalidation: like `neoCardAsksLeftOpen` for asks, a question ID that was in
  `standaloneQuestions` and is no longer there is dropped from the cache and read again, so an
  answer, retirement or replacement after the first read is never shown stale.
- Phone: it reads the same publication shape. Its parser must accept a `cardReply` without
  `askId` and open the card by question ID, before slice 4 ships; until then it drops only
  these publications, as the web parser would.

## What does not change

- Proposals open before the upgrade keep their matter and attached card. Yes and no work as
  today until none is left open.
- The relayed session proposal (`cause = 'relay-session-proposal'`), goal cards and the other
  paths listed as keeping their ask in the matters design.
- Snapshot, inbox and search: both new cards are standalone cards, which they already show and
  answer. Only the card-reply publication changes, as above.
- `neo.todo.add` and its admission. Placing a todo is #12313, redone after this design.

## Slices

Each is off fresh `dev`, runs `bun run system-map impact --diff` and is usable when it ships.

1. **Build:** migration for `neo_matter_proposals` and `neo_questions.input_message_id`;
   repository reads and writes; `planNeoProposalYes` with table tests (missing project, missing
   goal, another proposal or open matter with the same title or key, a clean yes where the
   only match is the card itself). Nothing calls it yet.
   Estimate: 5 files, 140 lines, 160 test lines.
2. **Wire proposals:** the propose pipeline opens the standalone card and row, `replaces`,
   the yes and no in `answerQuestion`, `isHumanWorkDecision`, the answered note, the result
   union and the `neo.matter.propose` prompt. Tests: yes opens exactly one matter, a stale yes
   rolls back, no writes nothing, a chat reply is refused, a retry returns the same card, a
   changed proposal with the same title and key replaces its card, and a competing proposal
   still refuses.
   Estimate: 7 files, 190 lines, 260 test lines.
3. **Build the standalone card-reply publication:** optional `askId` in the shared type,
   schema, append check, `findCardReply`, `writeCardReply`, the `neo.question.get` result, the web
   parser and resolver, and the question loader `NeoLive` passes to `useNeoCardReplyLines`.
   Nothing writes one yet. Tests: an append without `askId` is accepted only for a standalone
   card, a retried mutation returns the same publication, a second card for the same messages
   revises it, `neo.question.get` returns the six added fields, and the web shows the open
   card's buttons, follows a replaced card to its replacement, shows a custom yes/no label and
   a choice answer's labels, and re-reads a card that leaves the open list.
   Estimate: 9 files, 120 lines, 220 test lines.
4. **Wire Neo's standalone question:** the standalone branch in `neo.question.ask`, the
   served-message column write, the `card_reply` text and the prompt. Tests: an unbound input
   opens no matter, a draft with `todoId` or `sourcePlan` still does, the reply publication
   marks the human message as replied, and a chat answer is refused and names the served input.
   Estimate: 4 files, 70 lines, 150 test lines.
