# Cards: Neo judges a free reply

Status: proposal. Design only; no code in this PR.

When the human quotes an open card in chat and writes words instead of
pressing a button, the daemon decides today with a string rule
(`planNeoChatCardAnswer` in `lib/neo/intake.ts`):

- On a reply or yes/no card, any words are recorded as the answer. A
  question back ("which teams?") closes the card as if it answered it.
- On a choice card, words that are not an option or its number leave the
  card open. Neo sees the message, but nothing asks it to judge the words,
  so a card the human already answered in words keeps waiting on them.

Neo judges the words instead; a yes that grants authority or ends
something stays on the human's button.

## Button-only cards

A card is button-only when its yes approves work, applies a change or ends
something. One predicate, `needsButton(question)` next to
`isHumanWorkDecision` in `lib/neo/proposal.ts`, reads facts the card already
has:

- a work proposal or relayed-session proposal (`isHumanWorkDecision`);
- a plan sign-off (`cause = NEO_PLAN_SIGNOFF`);
- a home proposal (`confirm` set) or a session archive card (`archive` set);
- a daemon apply card: rule changes, pack settings and the coding pack's
  home repository. `applyOrKeepCard` and the settings `choiceCard` in
  `preference-questions.ts` open them with `cause = 'apply'` (an existing
  column, no migration);
- a goal confirm card (`cause = NEO_GOAL_CONFIRM`, from the goal final
  standard design).

On a button-only card a yes comes only from the button
(`neo.question.answer`, local user). A no may come from chat and carries the
human's own words. Every other card is ordinary.

## The chat path

1. **Exact picks stay immediate.** On an ordinary choice card, a reply that
   is an option or its number is recorded at intake as today. Nothing else
   is recorded at intake: `planNeoChatCardAnswer` loses its free-text arm and
   the relayed-card (`routed`) arm, and `recordNeoReplyAnswer` skips
   button-only cards (today it skips only `isHumanWorkDecision`). So "1" in
   chat no longer applies a rule or setting; it goes to Neo like other words.
2. **Neo gets the words with the card id.** Unchanged: the message already
   reaches Neo as `<human-message id=… question=…>` with the card text.
3. **Neo decides.** `root.md` gains one rule: when a human message quotes an
   open card, decide whether the words answer it.
   - They answer it or give a direction: call `neo.question.recordReply`.
   - They make it unnecessary: `neo.question.retire`, quoting the words.
   - They ask something back or are unrelated: answer the human and leave
     the card open.
   - On a button-only card the words say yes: leave it open and tell the
     human to press the card's button.
4. **`neo.question.recordReply {questionId, messageId, declined?}`**, one new
   operation and one pipeline. Gates, first failure wins:
   - the caller is the Neo session that owns the card's ask;
   - the card is open and not held;
   - `messageId` is a stored human message in that conversation that quotes
     this card; the answer is that message's text, read by the daemon, so
     Neo cannot change the words;
   - on a button-only card: `declined` must be true, and the words must not
     be an option, an option's number or `yes` (trimmed, any case); else
     `button_required: only the human's button says yes on this card`.

   It records the words as the answer with `answeredBy = 'chat'` through
   `answerQuestionWithPlanGuard`, the same write a chat pick uses. Whatever
   waits on the card (a todo's worker through the answer delivery, a goal
   round through `goal.answer`) reads those words. Every reader that applies
   or approves compares the answer to its apply option or `yes`, so a
   recorded no never applies. The goal final standard reads a confirm
   answer as yes only when it is `yes` from the button, else as a no with
   these words.

## What the human sees

- Words that answer: the card leaves the open list and its answered-card
  record shows (below).
- Words that do not: the card stays open, and Neo's chat reply answers the
  question or says the button is needed. The daemon adds no notice of its
  own, so the text is in Neo's reply language; clients get no new strings.
  The English "The card is still open" notice stays only for plan-guard
  refusals of an exact pick.

## Answered-card records

No change to the record design. A Neo-recorded reply is an ordinary row with
`answeredBy = 'chat'`. The shared formatter already shows an answer that is
not an option, `yes` or `no` as the typed text, so a decline shows the
human's words, never "Confirm" or "Cancel". The line sits at the time of the
record call, just after the human's message.

## Acceptance tests

Tests call the named operation or the intake pipeline.

1. Intake: a free reply to a reply card or a choice card leaves it open; an
   option number on an ordinary choice card still records it.
2. Intake: "1" on a rule apply card leaves it open and applies nothing.
3. `recordReply` on a choice card with a quoting message records the
   message's exact text; the waiting todo's next turn sees those words.
4. `recordReply` with a `messageId` that does not quote the card, or from
   another session, is refused; the card stays open.
5. `recordReply` on a work proposal with "yes, do it" and no `declined` is
   `button_required`; with `declined` it can only record a no. Either way
   the ask stays unaccepted.
6. `recordReply` with `declined` on a goal confirm card and "no, it still
   lacks X" records those words; the next round reads a no.
7. `recordReply` on a home proposal with words equal to its option is
   `button_required`.
8. Neo eval: a quoted "which teams?" on a reply card leaves it open and Neo
   answers the question.
