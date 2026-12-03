# Cards: Neo judges a free reply

Status: proposal. Design only; no code in this PR.

When the human quotes an open card in chat and types words, a string rule
decides today (`planNeoChatCardAnswer`, `lib/neo/intake.ts`). Any words
answer a reply or yes/no card, so a question back ("which teams?") closes
it. On a choice card an option or its number fires the button's effects
(apply a rule, mark a todo done). Other words are recorded on a choice card
bound to a worker's question (the answer route), and go to that worker;
on any other choice card they leave it open and nothing asks Neo to judge
them. Work proposals and relayed-session work decisions
(`isHumanWorkDecision`) are skipped at intake, so any words leave them
open. Instead, Neo judges the words and only the button picks
an option.

## The rule

A chat reply never picks an option and never says `yes`. Every daemon
effect on an answer (proposal approval, plan sign-off, home save, archive,
rule and setting apply, the coding home repository, daemon card actions,
removed-prerequisite removal, goal completion) matches an exact option or
`yes`, so none fires from chat, on cards already open too. This replaces
point 5 of [card kinds](card-kinds.md) ("1" in chat no longer picks) and
the intake rule of [chat reply keeps choice open](chat-reply-keeps-choice-open.md)
(intake now records nothing; a card that waits on a todo still stays open
until Neo records the words). Two prompt sentences change with it:
`neo.question.ask.md` stops saying the card "accepts replies by number",
and `neo.question.retire.md` lists the daemon cards as unretirable.

It also ends the rule-save citation path. `neo.rule.save` from Neo passes
only when `readNeoRuleApproval` (`neo-rule-answer.ts`) finds a chat answer
that picked apply, which can no longer exist. A button apply already saves
the rules (`applyNeoRuleAnswer`), so the citation path and its `messageId`
input are deleted, `neo.rule.save` stays a local-user call, and
`neo.rule.save.md` tells Neo to use `neo.rule.ask` and let the human press
Apply.

## The chat path

1. **Intake records nothing.** `planNeoChatCardAnswer`,
   `recordNeoReplyAnswer` and its "The card is still open" notice are
   deleted. The message reaches Neo as today, as
   `<human-message id=… question=…>` with the card text.
2. **Neo decides.** `root.md` gains one rule for a message that quotes an
   open card:
   - it answers or gives a direction: `neo.question.recordReply`;
   - it makes the card unnecessary: `neo.question.retire`, quoting it; if
     refused, leave the card open and tell the human;
   - it asks back or is unrelated: answer the human, leave the card open;
   - it picks an option, or says yes on a yes/no card: tell the human to
     press the button.
3. **`neo.question.recordReply {questionId, messageId, declined?}`**, one new
   operation and pipeline. Gates, first failure wins:
   - the caller is the Neo session that owns the card's ask;
   - the card is open and not held;
   - it is not a button-only card: a work proposal or relayed-session work
     decision (`isHumanWorkDecision`), a daemon card (`cause` in
     `daemon-cards.ts`: hold, pause, human step, worker blocker, retries,
     overdue check), a removed-prerequisite card or a plan sign-off. Closing
     one releases or settles work (`applyCardWait` returns a waiting todo
     to the queue; a proposal yes keeps the ask open and queues held goal steps
     directly; a no drops the ask, whose `settleAsk` queues them too), so "keep it on hold until Friday" could start work.
     `button_required`; Neo tells the human to press the button, or acts
     with its own todo tools. `neo.question.retire` refuses these too
     (`human_decision_required`; today it refuses only work decisions and
     sign-offs);
   - `messageId` is a stored human message in that conversation that quotes
     this card; the daemon reads its text as the answer, so Neo cannot
     change the words;
   - on a choice card the words are not an option or an option's number,
     and on a yes/no card or a one-option (confirm) choice card not `yes`
     (trimmed, any case): `button_required`. A reply card has no button, so
     `yes` there is ordinary words;
   - on a yes/no card `declined` must be true, else `declined_required`. The
     daemon cannot read meaning; the flag is Neo's statement that the words
     are a no. A misread can only decline, never approve.

   It writes through `answerQuestionWithPlanGuard` with
   `answeredBy = 'chat'`; whatever waits on the card reads the words. A
   rule or setting card lives on a synthetic card ask
   (`cardAskId`), which `answerQuestion` settles only on its apply or keep
   option. A chat answer also calls `settleCardAsk`, which drops that ask
   with the human's words as its outcome; it is a no-op on other asks.

## Completion checks

`core.human_confirmed` (`core-todo-checks.ts`) passes today on any human
answer. A chat answer now passes it only on a reply card, whose words are
the decision; a yes/no or choice card needs a button answer. A free decline
leaves the todo and its successor unfinished; Neo settles them.

## Goal confirm

Today every goal card is a reply card (`goal-sink.ts`), so it takes words
from chat as above. The goal final standard design (#12250, not yet
merged) adds a yes/no confirm card (`NEO_GOAL_CONFIRM`) for a `met` reading, which
has the yes button. `goal.answer` takes a confirm answer only from Neo's
card job (direct calls get `human_only`). That design also
adds `answeredBy` to the job payload (`queueNeoGoalAnswer` carries only
goal, question and answer today); only `yes` from the button is
a yes, anything else is a no with its words.

## What the human sees

A reply that answers closes the card and leaves its answered-card record.
One that does not leaves the card open, and Neo's reply says why, in the
human's language. No new client strings; refusals go to Neo only. The
record design is unchanged: the line sits at the `recordReply` time, so it
may follow later messages, and a plain `no` shows the card's no label.

## Acceptance tests

Tests call the intake pipeline or the named operation.

1. Intake: "1", an option's text or free words on any card leave it open.
2. `recordReply` on a choice card records the message's exact text; the
   waiting todo's next turn sees those words, and on a worker-bound card
   the answer delivery still sends them to that worker.
3. "1" or an option on an open rule, setting, home repository or home
   proposal card, or `yes` on the one-option home proposal, is
   `button_required`; nothing is applied. On the two-option rule card `yes`
   is free words: it closes the card, applies nothing and drops its card
   ask with those words.
4. Any words on a hold or `human_step` card are `button_required`; the held
   todo stays held and is not dispatched until Start is pressed.
5. A `messageId` that does not quote the card, or another session, is
   refused; the card stays open.
6. Work proposal with a held goal step, and a relayed-session decision on
   an adopted todo: "yes, do it" or "no, wait for the audit", with either
   flag, is `button_required`; the card and ask stay open, no goal step is
   queued, the todo keeps waiting and its worker gets nothing.
7. Goal confirm (the yes/no card from #12250): a button `yes` completes;
   a typed `yes` is `button_required`; a direct `goal.answer` is
   `human_only`; "no, it still lacks X" with `declined` reaches the next
   round as a no with the words.
8. `core.human_confirmed` on a yes/no card: a declined chat reply leaves the
   todo and its successor unfinished; a button answer completes it; a chat
   reply on a reply card completes it.
9. A typed `yes` on a reply card, including today's goal card, is
   recorded as the answer.
10. Neo eval: a quoted "which teams?" on a reply card leaves it open and Neo
    answers the question.
