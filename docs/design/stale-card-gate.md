# Remind Neo about open questions after a human message

Neo can acknowledge “Skip the call, send me a draft” and leave “When should
I call?” in the inbox. Code gives Neo one more chance to decide. Only Neo
can interpret the redirect. The reminder cannot guarantee closure.

## One reminder per turn

Add a root Neo SDK `Stop` hook beside `UserPromptSubmit` in
[`neoPlanContextHooks`](../../packages/daemon/src/lib/agent/neo-plan-hook.ts).
On the first stop, before the SDK result clears the turn, run one superpipe
path. Read the facts, call the pure
`decideCardsAfterHumanMessage(openCards, messageRefs)`, then return
`{ decision: 'block', reason }` only for a nonempty list. Allow the next
stop (`stop_hook_active`) even if cards remain open.

- Take all distinct human IDs consumed in this turn from `humanInputs`.
  Verify them with `receivedHumanInputs`. Ignore queued and system inputs.
- Read the session's current open, unheld cards created before each message.
  This already excludes answered, retired and replaced cards. Publishing a
  chat reply alone leaves the card open.
- A direct question reference selects only that card, including a standalone
  card. A closed or unknown reference selects nothing. Otherwise match the
  exact ask (matter) from the reply, origin or recorded input binding.
  An unbound request selects nothing, even in the same session.

Use this exact private reminder. Repeat the last line once per matching
card with its message IDs in order.

```text
Review these open questions against the listed human messages.
Use neo.question.recordReply only for a clear answer sent as a reply to that card.
If an unquoted answer or redirect makes the question unnecessary, use neo.question.retire with messageId and quote the human in reason.
If the question changed, use replaces. If unclear, unrelated or awaiting a button, leave it open.
Card <card-id> | messages <message-ids> | <question>
```

## Retirement evidence

When the human's words cause retirement, Neo cites the message using an
optional `messageId` on
[`neo.question.retire`](../../packages/daemon/src/lib/neo/question-operations.ts).
For a cited message, verify it was consumed by this session in this turn,
matches the card and contains the nonblank quote in `reason`. Reject a bad
citation before writing. Save the reason as usual, for example “Skip the
call” cancels the need to pick a time. Retirement records no human answer
or approval. If a formal answer is required, ask for a direct reply or
the required button.

A match alone says nothing about why Neo acted. Uncited retirements and
replacements keep their existing rules. Preserve all permission and hold
checks. Completing a todo still leaves unanswered questions visible.

## Implementation

Each step is a separate PR.

1. Expose consumed human IDs to root hooks and operation callers. Preserve
   single-origin behavior across batches, retries and turn resets.
   Estimate: 7 files, 55 lines, 70 test lines
2. Validate cited retirement reasons and share the pure matching decision
   with the hook. Cover unrelated replacements and unbound requests.
   Estimate: 6 files, 95 lines, 105 test lines
3. Wire the one-shot reminder into the root hook. In a new Verify journey,
   observe one reminder for a missed redirect, the retired card's quote in
   Details and an unrelated open card left untouched.
   Estimate: 5 files, 75 lines, 95 test lines
