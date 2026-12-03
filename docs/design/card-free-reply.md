# Cards: Neo judges a free reply

Status: proposal. Design only; no code in this PR.

A card has two routes. The normal one is its buttons. The second is chat:
the human quotes the card, or replies to it, in their own words. Today a
string rule decides the second route (`planNeoChatCardAnswer`,
`lib/neo/intake.ts`): any words answer a reply or yes/no card, so a question
back ("which teams?") closes it; on a choice card only an option or its
number counts, and on a card bound to a worker's question any words count.
Work proposals and relayed-session decisions are skipped, so words never
answer them.

Instead, Neo judges every chat reply to an open card, and a reply that
clearly answers it, including one that names an option or says yes, is its
answer. The daemon keeps the human's exact words beside it.

## The chat path

1. **Intake records nothing.** `planNeoChatCardAnswer`,
   `recordNeoReplyAnswer` and its "The card is still open" notice are
   deleted, which also replaces the intake rule of
   [chat reply keeps choice open](chat-reply-keeps-choice-open.md) and
   point 5 of [card kinds](card-kinds.md). The message reaches Neo as
   today, as `<human-message id=… question=…>` with the card text.
2. **Neo decides.** `root.md` gains one rule for a message that quotes or
   replies to an open card:
   - it clearly answers it: `neo.question.recordReply` with the answer it
     states;
   - it makes the card unnecessary: `neo.question.retire`, quoting it;
   - it asks back, is unrelated or is unclear: answer the human or ask, and
     leave the card open.

   Never turn the words into a different answer: record only what they
   say, and ask when in doubt. `neo.question.ask.md` drops "accepts replies
   by number".

3. **`neo.question.recordReply {questionId, messageId, answer?}`**, one new
   operation and pipeline. `answer` is an option (or options) of a choice
   card, `yes` or `no` on a yes/no card, and absent on a reply card, whose
   answer is the words. Gates, first failure wins:
   - the caller is the Neo session that owns the card's ask;
   - the card is open and not held;
   - it is not a button-only proposal (below): `button_required`;
   - `messageId` is a stored human message in that conversation that quotes
     or replies to this card;
   - `answer` fits the card's kind and options: `invalid_answer`.

   It writes through `answerQuestionWithPlanGuard` with
   `answeredBy = 'chat'`, so every effect runs as for the button (apply a
   rule, start a held todo, accept or drop a proposal). The daemon copies
   the message text into the existing `answer_provenance_json`
   (`NeoAnswerProvenance`: `words`, `via: 'neo-chat'`, `where` = the
   message id), so every chat decision traces to what the human typed;
   Neo cannot change the words.

## Button-only proposals

Only a work proposal whose work moves money, changes an account, or sends
or publishes outside stays button-only, the same three cases `root.md`
already makes Neo propose. `neo.ask.open` gains `buttonOnly: boolean`,
which Neo sets for those cases; the daemon stores it as the proposal
card's `cause = 'button-only'` (existing column, no migration). Proposals
opened before the change carry no cause and take chat answers.

Today proposal and relayed-session acceptance (`requireAcceptedAsk`,
`proposal.ts`) and archive approval (`session-archive-approval.ts`,
`planNeoArchiveCardActions`) require `answeredBy = 'button'`. They accept
`chat` too, except on a `button-only` card. `neo.question.retire` keeps
refusing proposals.

## Goal confirm

The goal confirm card of the goal final standard design (#12250, not yet
merged) follows this rule: a yes recorded from chat is a yes, with the
words stored. #12250 drops its "yes only by button" sentence.

## What the human sees

A reply that answers closes the card and leaves its answered-card record,
which shows the recorded answer as for a button answer, so a misread shows
at once. One that does not leaves the card open, and Neo replies in the
human's language. A button-only proposal stays open, and Neo asks the human
to press its button. No new client strings; refusals go to Neo only.

## Acceptance tests

Tests call the intake pipeline or the named operation.

1. Intake: "1", an option's text or free words on any card leave it open.
2. A choice card answered with an option: the card is answered by chat with
   that option, its provenance holds the exact message text, and a
   worker-bound card still delivers the answer to its worker.
3. "Yes, apply it" on a rule card, recorded as Apply: the rule is saved and
   the card ask settles as on a button press.
4. "Start it now" on a hold card, recorded as Start: the todo starts.
5. Work proposal with a held goal step: "yes, do it" recorded as `yes`
   accepts the ask and queues the step; "no, wait for the audit" recorded
   as `no` drops the ask.
6. A `button-only` proposal: `recordReply` with any answer is
   `button_required`; card and ask stay open, nothing is queued; the
   button still accepts it.
7. A `messageId` that does not quote this card, another session, or an
   answer not among the card's options is refused; the card stays open.
8. A reply card recorded without `answer` stores the words as the answer.
9. Neo eval: a quoted "which teams?" on a reply card leaves it open and Neo
   answers; "the second one" on a two-option card records the second
   option, never the first.
