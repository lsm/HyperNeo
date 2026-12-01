# A chat reply that picks nothing leaves a choice card open

A running todo that waits on the human's choice keeps getting Resume/Remove
cards that do not offer the choice (#12132). This note fixes the first wrong
decision in that loop.

## The loop

1. Neo asks a choice with `neo.question.ask {todoId}`. While the card is open
   it covers the todo (`neoTodoCovered`), so `nextStepOwner` returns `human`
   and no wake fires.
2. The human replies to the card in chat with a remark, not a pick.
   `recordNeoReplyAnswer` (`intake.ts`) asks `neoChoiceByNumber` for a pick,
   gets `null`, and stores the words as the answer (`picked ?? words`). The
   card is closed with no option chosen.
3. Nothing covers the todo now. Its worker is idle, so `nextStepOwner`
   returns `idle_worker` and Neo is woken to "continue it, mark it done, or
   remove it". Neo still needs the choice and opens a Resume/Remove card with
   `neo.todo.hold {decision: true}`. A chat reply closes that card the same
   way, and the loop repeats.

The first wrong decision is step 2: words that choose nothing are recorded as
the answer to a card that asks for a choice. A `yesno` card has the same gap:
`neoChoiceByNumber` returns `null` for any kind but `choice`, so any words
close it today.

## Fix

A chat reply to an open card with options (`choice` or `yesno`) answers it
only when it picks. Any other words leave the card open.

- **A pick on a `choice` card** is what `neoChoiceByNumber` returns, or a
  reply that is exactly one option's text after trimming. Today the
  exact-text case only works because the words are stored whole; it stays a
  pick.
- **A pick on a `yesno` card** is a reply equal, after trimming and ignoring
  case, to `yes`, `no`, or the card's stored `yesLabel` or `noLabel`.
- **Worker questions keep free text.** A card bound to a worker's question
  (`questionAnswers.bind`, `question-operations.ts`) sends its answer to the
  worker, and free words are a real answer there. Its todo is `needs-human`,
  not `idle_worker`, so it is not part of the loop.
- **`reply` cards**, which have no options, keep taking the words.

The decision is one pure function, `planNeoChatCardAnswer(question, words,
routed)`. It returns the answer to record, or a refusal when the reply picks
nothing. `routed` is whether the card has a worker answer route.
`recordNeoReplyAnswer` reads the card and its routes, calls the function, and
writes the answer only when it returns one. A refusal comes back as
`answerRefusal`, the same field a guard refusal uses today, so the intake
stage publishes its existing notice ("The card is still open. ...") and
nothing new is built. The words also reach Neo as the human's chat message
quoting the card, so Neo can reply, or replace or retire the card when the
words settle it.

The tool description `neo.question.ask.md` says "Use Reply in chat for free
text". It changes to say that free text reaches Neo in chat and leaves the
card open. `card-kinds.md` point 5 says other wording "is recorded as plain
words"; it changes to say the card stays open.

## Why this closes the loop

A card with options now closes only when the human picks or Neo replaces or
retires it. While it is open the todo stays covered, the owner stays `human`,
and the idle-worker wake that started the loop cannot fire. So a running todo
that waits on the human's choice keeps a card that offers the choice, which is
the done condition of #12132. A Resume/Remove card that is already open stays
open under the same rule.

## Tests

- Replay of #12132: a choice card covers a running todo with an idle worker.
  A chat reply that picks nothing leaves the card open and the todo covered,
  and `nextStepOwner` returns `human`. Without the fix the card closes and it
  returns `idle_worker`.
- The same remark publishes the "The card is still open." notice.
- A reply by number, and a reply equal to one option's text, answer a choice
  card.
- A `yesno` card: `yes`, `no` and each stored label answer it; a remark
  leaves it open.
- The same remark on a Resume/Remove card leaves it open.
- A worker-question card and a `reply` card still record the words.
