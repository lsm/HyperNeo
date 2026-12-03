# Cards: Neo judges a free reply

Status: proposal. Design only; no code in this PR.

When the human quotes an open card in chat and writes words instead of
pressing a button, the daemon decides today with a string rule
(`planNeoChatCardAnswer` in `lib/neo/intake.ts`):

- On a reply or yes/no card, any words are recorded as the answer. A
  question back ("which teams?") closes the card as if it answered it.
- On a choice card, an option or its number is recorded; other words leave
  the card open, and nothing asks Neo to judge them.
- An option typed in chat fires the same effects as the button: it applies
  a rule or setting, marks a todo done, removes todos.

Neo judges the words instead, and only the button picks an option.

## The rule

A chat reply never picks an option and never says `yes`. Every effect the
daemon runs on an answer (proposal approval, plan sign-off, home save,
archive, rule and setting apply, the coding home repository, daemon card
actions such as Mark done or Remove, removed-prerequisite removal, goal
completion) matches an exact option or `yes`, so none of them can fire from
chat. This holds for cards already open, with no backfill and no list of
card kinds to maintain. It replaces point 5 of [card kinds](card-kinds.md):
"1" in chat no longer picks; the human presses the button.

## The chat path

1. **Intake records nothing.** `planNeoChatCardAnswer`,
   `recordNeoReplyAnswer` and its "The card is still open" notice are
   deleted. The message reaches Neo as today, as
   `<human-message id=… question=…>` with the card text.
2. **Neo decides.** `root.md` gains one rule: when a human message quotes an
   open card, decide whether the words answer it.
   - They answer it or give a direction: `neo.question.recordReply`.
   - They make it unnecessary: `neo.question.retire`, quoting the words. If
     retire is refused (a work decision, a plan sign-off, a card a todo
     waits on), leave the card open and tell the human.
   - They ask something back or are unrelated: answer the human and leave
     the card open.
   - They pick an option or say yes: leave the card open and tell the human
     to press its button.
3. **`neo.question.recordReply {questionId, messageId, declined?}`**, one new
   operation and one pipeline. Gates, first failure wins:
   - the caller is the Neo session that owns the card's ask;
   - the card is open and not held;
   - `messageId` is a stored human message in that conversation that quotes
     this card; the answer is that message's text, read by the daemon, so
     Neo cannot change the words;
   - the words are not an option, an option's number or `yes` (trimmed, any
     case); else `button_required: only the card's button picks an option`;
   - on a yes/no card, `declined` must be true: the words are recorded as
     its no, so Neo states that it read them as a no.

   It writes through `answerQuestionWithPlanGuard` with
   `answeredBy = 'chat'`. Whatever waits on the card (a todo's worker
   through the answer delivery, Neo for a daemon card) reads the words.

## Decline effects

The answer writer (`answerQuestion` in `neo-ask-todo-repository.ts`)
decides a work proposal's effects from the fact, not the text:

- a proposal answered `no`, or answered from chat, drops the ask;
- held goal steps are queued only for a button answer that is not `no`.

Today a chat decline such as "no, wait for the audit" would keep the ask
open and queue the held steps.

## Goal confirm

The goal final standard admits a confirm `yes` only through this rule:
`goal.answer` takes a confirm `yes` only from Neo's card job, whose payload
(`queueNeoGoalAnswer`) gains the card's `answeredBy`, and only when that is
`button`. Any other confirm answer, from the job or from the local user
calling `goal.answer` directly, is a no carrying its words. A direct `yes`
from the local user is refused `button_required`.

## What the human sees

- Words that answer: the card leaves the open list and its answered-card
  record shows.
- Words that do not: the card stays open, and Neo's reply says why, in the
  human's language. Clients get no new strings; refusals go to Neo only.

## Answered-card records

No change to the record design. The record line sits at the time of the
`recordReply` call, so it may follow messages sent after the reply. The
formatter shows free words as typed; a plain `no` on a yes/no card shows
the card's no label, as a button no does.

## Acceptance tests

Tests call the intake pipeline or the named operation.

1. Intake: "1", an option's text or free words on any card leave it open.
2. `recordReply` on a choice card records the message's exact text; the
   waiting todo's next turn sees those words.
3. `recordReply` with "1" or an option on a `human_step` card, an open rule
   card, an open setting card, the home repository card and a home proposal
   is `button_required`; no todo is marked done, nothing is applied.
4. `recordReply` with a `messageId` that does not quote the card, or from
   another session, is refused; the card stays open.
5. `recordReply` on a work proposal: "yes, do it" is `button_required`;
   "no, wait for the audit" with `declined` drops the ask and queues no
   held step; without `declined` it is refused.
6. Goal confirm: a button `yes` completes; a typed `yes` is
   `button_required`; a direct `goal.answer` `yes` from the local user is
   refused; "no, it still lacks X" with `declined` reaches the next round as
   a no with those words.
7. Neo eval: a quoted "which teams?" on a reply card leaves it open and Neo
   answers the question.
