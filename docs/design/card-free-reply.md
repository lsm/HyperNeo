# Cards: Neo judges a free reply

Status: proposal. Design only; no code in this PR.

A card has two routes. The normal one is its buttons. The second is chat:
the human quotes the card, or replies to it, in their own words. Today a
string rule decides the second route (`planNeoChatCardAnswer`,
`lib/neo/intake.ts`): any words answer a reply or yes/no card, so a question
back ("which teams?") closes it; on a choice card only an option or its
number counts, and on a card bound to a worker's question any words count.
Work proposals and relayed-session decisions are skipped.

Instead, Neo judges every chat reply to an open card, and a reply that
clearly answers it, including one that names an option or says yes, is its
answer. The daemon checks only what is deterministic and keeps the human's
exact words beside the answer.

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

   After recording, Neo's next reply must echo it in the human's language:
   "Recorded: <answer>, from your words: <words>". A wrong reading shows at
   once, while the effect can still be undone.
   `neo.question.ask.md` drops "accepts replies by number".

   Rule cards stay button-only (below), so nothing writes a chat apply on
   them any more and `neo.rule.save`'s citation path (`readNeoRuleApproval`
   requires `answered_by = 'chat'`) can never pass. It is deleted with its
   `messageId` input; a button apply already saves the rules
   (`applyNeoRuleAnswer`). `neo.rule.save.md` and the rule-save sentence in
   `root.md` ("cites the consumed human apply answer") tell Neo to use
   `neo.rule.ask` and let the human press Apply.

3. **`neo.question.recordReply {questionId, messageId, answer?}`**, one new
   operation and pipeline. `answer` is an exact option (or options) of a
   choice card, `yes` or `no` on a yes/no card, and absent on a reply card
   or on a choice card bound to a worker's question (an answer route), whose
   answer is then the words, delivered to that worker as today. Gates, first
   failure wins:
   - the caller is the Neo session that owns the card's ask;
   - the card is open and the human has not put it aside (`heldAt` unset;
     a hold card, cause `hold`, still takes Start);
   - the card, or this answer, is not button-only (below):
     `button_required`;
   - `messageId` is a stored human message in that conversation that quotes
     or replies to this card;
   - `answer` is one of the card's real options or `yes`/`no` on a yes/no
     card, or absent where words are allowed: `invalid_answer`.

   It writes with `answeredBy = 'chat'` through
   `answerQuestionWithPlanGuard`, which gains the provenance argument
   `answerQuestion` already takes and a `requireUnheld` flag that only
   `recordReply` sets; with it the write re-checks that `heldAt` is unset.
   The button (`neo.question.answer`) still answers a card the human set
   aside. Effects run as for the button. The daemon copies the message text
   into the existing `answer_provenance_json` (`NeoAnswerProvenance`:
   `words` = the text, `via: 'neo-chat'`, `viaName: 'Neo'`, `where` = the
   message id, `when` = its ISO time, `at` = its timestamp); Neo cannot
   change the words. The operation's result carries the answer and words
   Neo echoes.

   Two readers of that column branch on `via = 'neo-chat'`: the settlement
   query (`neo-ask-settlement.ts`) gives such an answer no note to wait for,
   since Neo recorded it itself, so the ask still auto-settles;
   and the Work card (`NeoAskTodos.tsx`) shows only the words, without the
   "Relayed by" label, `where` or `when`.

## Button-only

The daemon derives it from facts the card already records, never from a
caller's flag. Everything below marked new is work this design adds; the
rest exists today. A card is button-only when:

- it is a work proposal or relayed-session decision
  (`isHumanWorkDecision`): no recorded fact says whether that work moves
  money, changes an account or sends outside, so every proposal, legacy or
  new, keeps the button, and `requireAcceptedAsk` keeps requiring it;
- it archives sessions (`archive` set) or saves a home file (`confirm` set);
- it applies rules or settings (a `neo_rule_proposals` or
  `neo_pack_preference_proposals` row for the card) or creates the coding
  home repository. New: the coding pack (`packs/coding/home/github.ts`)
  opens that card with `cause = 'button-only'`, and its reader, which
  checks only `answeredByHuman` and `humanPickedApply` today, also
  requires `answeredBy = 'button'`, so a card opened before the change
  cannot apply from chat;
- it resolves a home sync conflict (Keep local or Use remote installs a
  version and pushes the merge to origin) or sets up Codex (migrates the
  host configuration, may enable remote control, restarts Codex Desktop).
  New: their openers (`home/conflicts.ts`, `codex-setup-question.ts`),
  which set no cause today, set `cause = 'button-only'`, and their readers
  (`requireHomeChoice`, `codexSetupQuestion.answer`), which accept any
  human answer today, require `answeredBy = 'button'`, so cards already
  answered by chat cannot apply either;
- it has `cause = 'button-only'`. New: `neo.question.ask` gains
  `buttonOnly: true` (not in `AskKinds` today), which sets that cause; a
  caller can only add the restriction. The sign-off branch refuses
  `buttonOnly` on a plan sign-off, whose cause (`NEO_PLAN_SIGNOFF`) its
  completion and retirement guards read.

Before accepting card replies after upgrade, backfill `cause = 'button-only'`
on open, cause-less cards from these three openers in one transaction. Match
the home repository card by `neo_home_github.question_id`, a home conflict by
recomputing `homeConflictQuestionId` with the home root and stored revisions
as `requireHomeChoice` does, and Codex setup by matching the ask ID to
`neoDerivedId('codex-setup:' + question.id)`. Keep the original card, ask and
hold state. A typed reply then leaves the card open for its button.

A card bound to a worker's question keeps today's behaviour: intake
already records chat words on it and delivers them to the worker
(`routed` in `planNeoChatCardAnswer`), and `recordReply` does the same.
Binding a worker's own effects (payment, account changes, outside sends in
a granted app) to a button approval is a separate change; this design
neither widens nor narrows what a worker receives.

**Every effect reader checks the button too.** Refusing `recordReply` is
not enough: a chat answer stored before the change, or retried later,
must not apply. New: each reader that applies a button-only card's effect
requires `answeredBy = 'button'`, beside the reader checks above:
`requireHomeConfirmation` (`home/confirmation.ts`, today any human answer),
`applyNeoRuleAnswer` and `neo.rule.applyAnswer` (`neo-rule-answer.ts`,
today `button` or `chat`), and `applyPackPreferenceAnswer` and
`pack.preferences.applyAnswer` (`pack-preference-answer.ts`, today `button`
or `chat`). Proposal acceptance and archive approval already do.

On other cards, an answer that removes work (`Remove` on a daemon card,
`Remove these` on a removed-prerequisite card) is button-only too, at
both ends. New: `recordReply` refuses it, and the effects require
`answeredBy = 'button'`: `planNeoDaemonCardActions` (`daemon-cards.ts`)
plans no `neo.todo.remove` for a chat `Remove`, and
`planNeoRemovedPrerequisiteAnswer` (run inside
`answerQuestionWithPlanGuard`) writes no removal for a chat
`Remove these`. A chat `Remove` stored by today's intake before the change
then removes nothing on the next refresh. Start and the other answers are
unchanged.
Everything else is reversible and proceeds from chat: start, resume, retry,
keep waiting, mark done, continue, a plan sign-off, any Neo question.
`neo.question.retire` keeps refusing proposals.

## Goal confirm

The goal confirm card of the goal final standard design (#12250, not yet
merged, `cause = NEO_GOAL_CONFIRM`) is not an exception. It follows the
general rule like every other card: Neo judges a chat reply, `recordReply`
records `yes` or `no` with the words, and Neo echoes it.

## What the human sees

A reply that answers closes the card, Neo echoes what it recorded and the
words it read, and the card's answered record shows the answer. One that
does not leaves the card open, and Neo replies in the human's language. On
a button-only card Neo asks the human to press the button. No new client
strings; refusals go to Neo only.

## Acceptance tests

Tests call the intake pipeline or the named operation.

1. Intake: "1", an option's text or free words on any card leave it open.
2. A choice card answered with an option: answered by chat with that
   option, provenance holds the exact message text, the result carries both
   for the echo, and a worker-bound card still delivers to its worker.
3. "Start it now" on a hold card, recorded as Start: the todo starts.
4. A reply card, and a choice card bound to a worker's question, recorded
   without `answer` store the words as the answer; the worker gets them.
   An ask whose last card was answered by `recordReply` auto-settles, and
   its Work card shows the words without "Relayed by".
5. `button_required` for any answer on a new and a legacy work proposal, a
   relayed decision, an archive card, a home proposal, a rule card, a
   setting card, the home repository card, a home conflict card, the Codex
   setup card and a `buttonOnly` Neo card, and for `Remove` on a hold card;
   card and ask stay open, nothing is queued or applied; the button still
   works. A home conflict, home proposal, rule, setting or Codex setup card
   already answered by chat before the change: `neo.home.save`,
   `neo.rule.applyAnswer` and `pack.preferences.applyAnswer` refuse it,
   and Codex setup is not approved. Start with open, cause-less home
   repository, home conflict and Codex setup cards and an ordinary choice
   card. After startup, a chat reply to each of the three gets
   `button_required` and leaves the original card open, and its button
   still works. The ordinary card still accepts chat. A daemon card whose
   `Remove` was stored from chat before the change, with its action still
   pending, removes nothing on the next refresh; a chat `Remove these`
   removes no todo.
6. A `messageId` that does not quote this card, another session, a card
   the human set aside, or an answer not among the card's options is
   refused; the card stays open. The button still answers a set-aside card.
7. Neo eval: a quoted "which teams?" leaves the card open and Neo answers;
   after a recorded answer Neo's reply echoes the answer and the words.
