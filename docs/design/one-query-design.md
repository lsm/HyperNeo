# One query for Neo message history

Use one indexed `UNION ALL` in the daemon. It returns one ordered page of human messages, Neo publications, and answered cards. The three source tables already hold the necessary facts. A new read is straightforward. Preserving delivery status, attachment references, and reply previews within the same SQL statement is most of the work.

The main message list renders the page as returned. It stops reading both per-stream APIs and the answered-card snapshot. Keep open questions actionable in Needs You and feed existing Scheduled runs directly from the snapshot. Show live session notices as a separate block using the existing notice renderer. These controls and notices leave the chronological message list. Full cards, attachment bytes, and linked session details load when opened.

## Page contract

Add a human-only `neo.conversation.timeline.read` operation. Use the answered-card snapshot’s authorization for local Web and paired human devices. Check the requested conversation against the current `neo_conversation` row inside the statement. Keep the existing `neo.conversation.read` contract for agent tools. It mixes in session messages and wakes, uses another cursor, and reads details row by row.

Return `conversationId`, typed rows, first and last cursors, and a flag for more rows in the requested direction. Default to 20 rows. The opaque cursor carries the conversation and `(timeMs, kind, stableId)`. Use the stored sequence for each message kind and the question ID for answers. Rank human messages, publications, then answers for ties, preserving the relative order of these three kinds today. Use an exclusive cursor. Initial and older reads select newest first, then return chronological order. Forward reads select oldest first. Fetch one extra candidate to determine whether more rows exist in the requested direction. Bind cursors to the conversation and discard loaded pages if it changes.

Clients prepend or append whole adjacent pages. Existing change events invalidate the head or a visible page so edits and delivery updates can appear without changing cursors. Reconnect refreshes the head and drops stale pages. If a refreshed head no longer overlaps the loaded window, reset to the new head. Clients use server row keys for scroll anchoring and the returned request IDs to settle pending sends.

## One statement

Apply conversation scope and the cursor inside each branch, then take at most `limit + 1` keys per branch. Merge and limit the keys before projecting details. Use the existing `(conversation_id, created_at, sequence)` indexes for messages and the partial `(answered_at, id)` index for answers. Bind ISO timestamps for message predicates and integer milliseconds for answer predicates. Convert shortlisted keys to a common millisecond order. Reuse the snapshot’s answer eligibility and membership rules, including standalone questions and parent-matter scope. Remove the 30-answer cap from this read.

Project renderable data in the same statement using page-scoped joins or aggregates. Include message payloads, image and video references, reply and delivery facts, linked preview labels, and the todo data needed by the bounded answer preview. Calculate publication reply status once for the page’s human IDs. Use the existing decoders, status rules, and answer formatter with the returned facts. A page makes one SQL execution, including on empty and legacy-data paths.

## Migration and performance

The union needs no row backfill, write changes, or initial migration. Older eligible answers appear on their natural page. A physical timeline table makes the top-N lookup simpler but needs a backfill and transactional writes for new messages and answers. Copying an answer is fine for display. Maintaining the copy across corrections, deletions, and changes to matter ownership is extra work, and status and media still need projection. If the union misses the budget, first measure the specific scan and add a targeted index only if it fixes the plan. Revisit a table if that still fails. Its migration would need synthetic coverage for restartable backfill, concurrent writes, and parity before cutover.

Set a **250 ms p95** hot-path budget from daemon RPC receipt through response encoding, for initial, older, and forward pages. Earlier synthetic measurements at 100,000 rows per kind found maxima of 11.838 ms for reply status and 23.336 ms for sparse answer membership. Each measurement covered one component read. The combined page still needs a benchmark. On current `dev` after merge, verify the real RPC and Web page with a fresh synthetic database, Bun 1.4.4, and CI or an isolated proof host. Check the query plan and count one statement per page. Measure 10,000 and 100,000 rows per kind with sparse eligible answers, timestamp ties, attachments, delivery failures, and concurrent writes. Include an empty conversation and synthetic legacy rows. Record page counts, skips or duplicates, latency, and exit status. Use synthetic upgrade fixtures only. Never read, copy, or modify the real database.

## PR split

1. Build the authenticated, read-only daemon operation, indexed key query, and typed contract. Verify page boundaries and membership.

   Estimate: 8 files, 170 lines, 110 test lines.

2. Add same-statement display facts. Verify the SQL count, latency, and render payload parity before wiring clients.

   Estimate: 5 files, 190 lines, 140 test lines.

3. Switch Web to the timeline operation and have it opt out of the legacy answer snapshot read. Keep compatibility for old clients.

   Estimate: 8 files, 190 lines, 120 test lines.

4. Switch iOS and Android in separate PRs after checking their call sites.

   Estimate: 4 files, 130 lines, 70 test lines per native client, provisional pending call-site review.

5. Remove the superseded Web merge in a deletion-only PR if it remains reachable during rollout. Keep the old readers for other callers.

   Estimate: 4 files, 180 lines, 60 test lines.

Budget about two engineering days for the daemon and Web, plus roughly half to one day per native client. The estimates are based on the 94-line existing union reader, 136-line status reader, 128-line Web projection, and two paging hooks. Checked system-map impact on the planned read and client paths at `dev` `73a0ee8e15`.

[Answered-card design](./answered-card-records.md) · [Daemon page worker](https://github.com/lsm/HyperNeo/blob/73a0ee8e15eda84bc448461a9967204e92cad54a/packages/daemon/src/storage/repositories/neo-conversation-page-worker.ts#L27) · [Answer scope](https://github.com/lsm/HyperNeo/blob/73a0ee8e15eda84bc448461a9967204e92cad54a/packages/daemon/src/storage/repositories/neo-answered-card-read.ts#L11) · [Web data sources](https://github.com/lsm/HyperNeo/blob/73a0ee8e15eda84bc448461a9967204e92cad54a/packages/web/src/neo/useNeo.ts#L278)
