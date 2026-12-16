# Close stale questions after a human message

Neo can acknowledge “Skip the call, send me a draft” and leave “When should
I call?” in the inbox. Before ending the turn, require Neo to account for
each related open question, even when it made no tool calls.

## Turn gate

The UI screenshot check can refuse a card before publication. A missed
decision has no publication to check. Use the same pattern at the root Neo
SDK `Stop` hook, registered beside `UserPromptSubmit` in
[`neoPlanContextHooks`](../../packages/daemon/src/lib/agent/neo-plan-hook.ts).

Run one superpipe path before the SDK result clears the turn. Read the
facts, call the pure `decideCardsAfterHumanMessage(openCards, messageRefs, neoActions)`,
then allow an empty result or return `{ decision: 'block', reason }` to Neo.
No new tool, table, background job or human notification.

- Retain all distinct IDs in the query runner's `humanInputs` for this
  attempt. Its single-origin check currently stops counting at two. Verify
  consumed human messages with `receivedHumanInputs`. Ignore queued inputs
  and system events.
- For each message consider earlier, unheld open cards owned by this
  session, including standalone cards. A direct quote selects only that
  question. Otherwise match the exact ask (matter) from the reply, origin
  or input binding. Only an unbound message falls back to the session.
  Never widen a closed or unknown card reference.
- Group by card ID with matching message IDs in order. Re-read on each
  stop. Committed answers, retirements and replacements remove the old
  card. Failed calls and published replies leave it unresolved.
- Accept a private `KEEP <card-id> <latest-message-id> <reason>` line per
  card before `No response requested.` in `last_assistant_message`. Allow
  this exception in the root turn instructions. Only a nonblank reason
  for the latest matching message clears that card from this turn's list.
  These lines supply `neoActions`. They neither hold the card nor grant consent.

Send this exact reminder to Neo, repeating the last line per unresolved
card in creation order, breaking ties by ID.

```text
These questions still need a decision. Read the listed human messages.
For a clear direct answer use neo.question.recordReply.
If moot, use neo.question.retire with reason. If changed, use replaces with replacementReason. Quote the human in either reason.
If unrelated, unclear or waiting for a button, put KEEP <card-id> <latest-message-id> <why it still needs an answer> before No response requested.
Card <card-id> | messages <message-ids> | <question>
```

Recheck after every correction. If a reminder returns the identical list
without progress, fail the turn explicitly with the unresolved IDs. Leave
the cards open on failure, including a failed read.

## Closure rules

A broad match costs Neo a review. A mistaken retirement can release work.
Matching alone never writes. Keep the direct-reply requirement for
`recordReply` and all owner, hold, button and waiting-todo checks.

Before retiring or replacing a matched card, verify a nonempty quote in
`retire.reason` or the new `replacementReason` on `ask` and `propose`
against the matched human text. Reject missing or invented quotes. Save
the reason on the old card in `retiredReason`, atomically with `replacedBy`
for replacement. For example, record “Skip the call” as the reason the
time is no longer needed.

Work can end without a message. Extend
[`planNeoQuestionPrune`](../../packages/daemon/src/lib/neo/todo-start-gate.ts)
to retire ordinary questions when their own `todoId` is done, as it does
for removal. The `todos` list only identifies waiting steps. Preserve
specialized approval and plan rules, including design scope after completion.
Keep `retireWhen` for earlier closure. Matter settlement already retires
open cards. Record the linked ID and terminal state for both paths
(todo done or removed, matter done or dropped). Never fabricate human words
or an answer for an automatic retirement.

## Implementation

Each step is one PR, limited to the named path and estimate.

1. Extend todo pruning and record matter settlement reasons. Update both
   tests that preserve done-todo cards. Cover unrelated waits.
   Estimate: 4 files, 35 lines, 75 test lines
2. Expose consumed IDs to root hooks and operation callers. Preserve
   single-input behavior across batches, retries and turn resets.
   Estimate: 7 files, 55 lines, 70 test lines
3. Validate quotes in retirement and replacement handlers. Share the
   matching rule with the gate. Cover rejected and racing writes.
   Estimate: 9 files, 145 lines, 130 test lines
4. Wire the decision into Neo's plan hooks. In a new Verify journey,
   observe the reminder after a missed redirect, the old card's quote in
   Details after retirement and an unrelated card still in the inbox.
   Estimate: 7 files, 140 lines, 130 test lines
