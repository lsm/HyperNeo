# Answer a card while delivery is slow

Use the isolated daemon and local WebSocket setup from
`pack-preference-answers.ts`. Use only synthetic records. Delay
`NeoService.deliverQuestionAnswers` by 350 ms for calls with a question ID.
Have the refusing GitHub stub delay a matching open pull request head by another
350 ms for the standalone approval. Leave all writes disabled in the stub.

1. Open a choice, a standalone exact-head approval, a relayed worker choice,
   a matter proposal, a tracked merge sign-off, a preference change and a rule.
   Use the worker writer and the tracked sign-off fixture in
   `merge-signoff-card-seed.ts`.
2. Time each human `operation.invoke` request for `neo.question.answer` from
   WebSocket send to the matching response. Sample the event loop every 5 ms.
   Require seven receipts within 200 ms each. Check the saved choices and job IDs.
   Only the standalone approval stays open until verification finishes.
3. Repeat with the processor stopped and restart on the same synthetic database.
   Reject a second submission for the pending approval. Expect seven completed
   jobs and seven answers after recovery, unchanged on another restart.
   With a different head, expect a retired card with no approval and an owner notice.
4. Return an unreadable head for all four attempts. Confirm the job fails and
   the card stays open with no answer. Check for one final warning with the
   question ID, job ID and failure reason. Require one owner notice with the
   reason and none during retries. Restore the matching head and press
   again. The new receipt must arrive within 200 ms and lead to one answer.
5. Change the stored approval check before starting the processor. Require
   one failed attempt, one owner notice, no approval and an open card that
   accepts a fresh press.
6. Run [proposal answers in chat](standalone-proposal-answer-records.md). Check
   that each pressed button becomes a single read-only answer and only the
   approved proposal opens a matter.
