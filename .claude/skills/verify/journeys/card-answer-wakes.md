# Answer a choice card during a snapshot wake read

Use the isolated daemon and connected WebSocket from `turn-delivery-cost.ts`.
Open Neo and create a choice card with Ship and Hold using the matter setup in
`card-answer-reply.ts`. Omit the artificial delivery delay.

1. Warm `gateway.run(neoWakeReads, { conversationId, limit: 50 })`. Seed one
   scheduled wake and its user message as in `neo-conversation-wakes.test.ts`.
   Add 30,000 later publications in that conversation with 24,000 characters
   of padding each. Match only the first producer input to the wake.
2. Start the same gateway read and immediately send `neo.question.answer` with
   Ship over the open socket. Measure both replies from the start of the read.
   Increase the fixture if the read finishes in under 200 ms.
3. Require a successful reply within 200 ms while the read is pending. Check
   that the read returns one wake with one addition and `neo.question.get`
   returns the saved selection. On the baseline the card waits for the read.
