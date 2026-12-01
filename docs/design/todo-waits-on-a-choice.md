# A todo waiting on the human's choice keeps its card

A running todo that waits on the human's choice can lose its card and then get
Resume/Remove cards that do not offer the choice (#12132). This note traces how,
says why the `todo_done` wait (#12089) did not prevent it, and proposes the fix.

## How the loop happens

1. Neo asks a real choice with `neo.question.ask {todoId}`. While the card is
   open, `neoTodoCovered` (`todo-state.ts`) covers the todo, so
   `nextStepOwner` (`attention/owner.ts`) returns `human` and no wake fires.
2. The human replies in chat to the card with a remark, not a pick.
   `recordNeoReplyAnswer` (`intake.ts`) asks `neoChoiceByNumber` for a pick;
   it returns `null`, so the words themselves are stored as the answer through
   `answerQuestion`. The card moves to `answered`.
3. Nothing replaces it. The card is not a daemon card, and for daemon cards
   `planNeoDaemonCardActions` (`daemon-cards.ts`) does nothing on an answer that
   is not one of its options. The todo stays `doing` with no card, hold or wait.
4. The worker sits idle waiting for the choice. `nextStepOwner` now returns
   `idle_worker`, and the wake says "Continue it, mark it done, or remove it."
5. Neo still needs the choice. A plain hold is refused with
   `hold_is_human: ... to ask the human, pass decision true`
   (`todo-operations.ts`), so Neo calls `neo.todo.hold {decision: true}`.
   `planNeoHoldCard` always builds a Resume/Remove card, and Neo puts the
   options in its text, where no button can pick them.
6. The human replies in chat to that card too. Step 2 repeats on it, the card
   closes, the worker is idle again, and step 4 opens the next Resume/Remove
   card.

Two decisions are wrong. Step 2 closes a card covering live work on words that
decide nothing, which is what lets the loop restart. Step 5 sends Neo to a card
that cannot carry the choice.

## Why #12089 did not cover it

#12089 gave a started todo a way to wait on another todo (`core.todo_done`),
because a hold card was the only way to pause one. That removed Resume/Remove
cards opened just to pause. Here nothing is paused on another todo: the todo
waits on the human, the card that held it was closed by a chat reply, and the
hold refusal told Neo that `decision: true` is how to ask the human. None of
those paths changed in #12089.

## Fix

1. **A chat reply that picks nothing leaves a covering card open.** In
   `recordNeoReplyAnswer`, a reply to a `choice` card answers it only with a
   pick when the card covers a todo that is still `todo`, `doing` or `blocked`.
   Other words leave the card open; they already reach Neo as an ordinary chat
   message quoting the card, so Neo can answer the human, replace the card with
   `neo.question.ask {replaces}`, or retire it when the words settle the step.
   Cards that cover no live todo, and `reply` cards, keep taking free text.
   A pick is a reply that names one option by number (`neoChoiceByNumber`), by
   letter (`B`, `选B`, `option b`, letter N meaning option N), or by its exact
   text after trimming. On a `multiple` card a list of numbers or letters, such
   as `1, 2` or `A and C`, picks each named option, as `neoChoiceByNumber`
   already does for numbers. Some clients still show options as A–F, but
   `neoChoiceByNumber` reads only numbers and ordinals and returns `null` for
   `Resume` or `B`. When these readings of one item name different options, as
   `B` does on options `B` and `Other`, the reply is ambiguous and is no pick:
   the card stays open and Neo asks. The decision is one pure function over the
   card, the words and the ask's todos,
   `planNeoChatCardAnswer(question, words, todos)`, returning a pick, no
   answer, or `invalid`. `recordNeoReplyAnswer` writes the answer only on a
   pick.
2. **Point Neo at the card that carries a choice.** The `hold_is_human`
   refusal, `neo.todo.hold.md` and the `idle_worker` wake text say: to ask the
   human a choice about a step, use `neo.question.ask` with its `todoId` and
   options; `decision: true` only asks to start, resume or remove it.
3. **Replace a wrong card that is already open.** A Resume/Remove card opened
   for a choice stays open under rule 1, and coverage keeps the wake away, so
   only Neo can repair it. Neo gets the turn: the human's non-pick reply reaches
   it as chat quoting that card. Because coverage also makes `nextStepOwner`
   return `human`, hiding a failed or idle worker, Neo cannot be left to notice
   this from the quote. The daemon adds one line to that message: "This card is
   still open and still holds the step. Answer the human; if the card is wrong
   or the reply settles the matter, replace it with neo.question.ask and
   replaces, or retire it." The line is a pure function of facts already
   recorded, the stored human words, the card and the ask's todos:
   `neoCardStillOpenLine` returns it when the card is an open choice card
   covering a live todo and `planNeoChatCardAnswer` gives no pick. It needs no
   new stored fact, because a pick either closed the card or still reads as a
   pick. All three places that build the message to Neo call it:
   `neoIntakeMessage` in the direct path, and the Neo Front delivery
   (`front-job.ts`) and handoff (`front-handoff.ts`), which rebuild the message
   from the stored input. Neo Front can answer and settle an input but has no
   tool to replace or retire a card, so when the line applies `front-job.ts`
   hands the input to Neo instead of delivering it to Front, the same route it
   takes when Front is off. When the card is wrong, Neo calls `neo.question.ask`
   with the `todoId`, the real options and `replaces` set to the Resume/Remove
   card. This works today: `requireNeoQuestionReplaceable` refuses only
   proposals and plan sign-offs, and `replaceQuestion` retires the old card and
   opens the new one in one transaction, so the todo stays covered throughout.
   `neo.todo.hold.md` and `neo.question.ask.md` say so in one sentence each.
   After the human picks, the answer goes to Neo, which continues the worker
   with it; if Neo does not, the idle worker wakes Neo as today.

Why this closes the loop: once a choice card covers the todo, it leaves `open`
only by a pick, a replacement or a deliberate retire by Neo. While it is open
the todo is covered, so `idle_worker` cannot fire and no hold card is needed.
The rule sits on the card, not its cause, so it also holds for chat replies to
Resume/Remove and other daemon cards that cover a todo.

No new state, table or card kind. Coverage, the owner decision and the wake
stay as they are.

## Tests

- Replay: a choice card covers a running todo; a chat reply with no pick leaves
  it open and the todo covered; `nextStepOwner` returns `human`, not
  `idle_worker`; a later reply by number answers it.
- A chat reply that is exactly one option's text, such as `Resume`, answers the
  card with that option, as a reply by number does.
- A chat reply `B` or `选B` on a three-option card answers it with the second
  option; `G` on that card is not a pick.
- On options `B` and `Other`, the reply `B` is no pick: the card stays open.
- On a `multiple` card, `1, 2` and `A and C` pick those options and close it;
  on a single-choice card the same replies are not a pick.
- A non-pick chat reply to a covering card puts the still-open line in the
  message Neo receives, on the direct path and when Neo Front delivers or
  hands off the input; a pick, or a reply to a card covering no live todo,
  does not.
- With Neo Front on, a non-pick chat reply to a covering card is handed to Neo
  and never delivered to Front, so Front cannot settle it; a pick or an
  unrelated message still goes to Front.
- Replay from the reported state: a Resume/Remove card covers a running todo
  whose worker waits on a choice; a chat follow-up question leaves it open and
  `nextStepOwner` returns `human`; `neo.question.ask` with `todoId`, options
  and `replaces` retires it and opens the choice card with the todo still
  covered; a reply by the option's text answers the new card.
- A `reply` card, and a choice card covering no live todo, still take free text.
- `neo.todo.hold` refused with `hold_is_human` names `neo.question.ask`.
