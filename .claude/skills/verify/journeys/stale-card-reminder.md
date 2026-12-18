# Remind Neo once about a card a human message made unnecessary

Use the scripted loopback model from `packages/daemon/tests/online/convo/neo-card-reply-turn.test.ts`
with an isolated daemon, so the model's turns are fixed.

1. Root Neo opens two cards: "When should I call?" on the matter `call` and an unrelated card on
   another matter. The human sends an unquoted, unbound-to-card message in the `call` matter:
   "Skip the call, send me a draft". The scripted model only acknowledges it.
2. At that first Stop the SDK receives one blocking reason: the fixed review header plus exactly one
   `Card <id> | messages <message id> | When should I call?` line. The unrelated card is not listed.
3. The model then calls `neo.question.retire` with `messageId` and `reason` quoting “Skip the call”.
   The second Stop (`stop_hook_active`) is allowed with no further reminder.
4. End state: in the web inbox the "When should I call?" card is gone and its Details show the
   quote; the unrelated card is still open. A message that is not bound to any matter or card
   triggers no reminder.
