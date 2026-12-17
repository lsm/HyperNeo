# One query for Neo message history

Use one indexed `UNION ALL` in the daemon to page human messages, Neo publications, and answered cards. Clients render those rows in server order from one API. Keep wakes, session notices, and open questions in their existing places and preserve their current rendering and interactions. The existing view still places those entries around the returned history. They stay outside the history cursor and this query change.

## Page contract

Add `neo.conversation.timeline.read` with the snapshot's local and paired human authorization. Check the requested conversation against the current `neo_conversation` row inside the statement. Keep `neo.conversation.read` for agent tools.

Return `conversationId`, `rows`, `firstCursor`, `lastCursor`, and `hasMore` in the requested direction. Default to 20 rows. Every row carries `kind`, `timeMs`, `stableId`, and a stable render key. The three payloads are `NeoConversationAskPageItem` with delivery, quotes, and media references, `NeoPublication` with a nullable renderable reply preview and source key, and `NeoAnsweredCard` with the existing bounded preview. Reuse the current display types. The daemon assembles reply and card previews so the client needs no lookup across history rows.

The opaque cursor binds the conversation and the exclusive tuple `(timeMs, kind, stableId)`. Use the existing ranks (human `0`, publication `1`, answer `5`). In each branch bind `T` as the cursor's canonical UTC ISO string with milliseconds for messages and as integer milliseconds for answers. For older pages use this predicate.

```text
branchTime < T OR
(branchTime = T AND branchRank < cursorRank) OR
(branchTime = T AND branchRank = cursorRank AND branchId < cursorId)
```

For forward pages use `>` in all three comparisons. Reduce the rank conditions before binding, so only a same-kind branch compares IDs. Message IDs in the cursor are integer sequences. Answer IDs are question IDs with binary text ordering. The initial page has no cursor. Take `limit + 1` keys from each branch, normalize the shortlisted times to integer milliseconds, then merge and limit by the full tuple. Initial and older pages select newest first and return chronological order. Forward pages select oldest first. The extra row determines `hasMore`.

Append or prepend adjacent pages as returned. Existing events refresh the head or an affected page. Reconnect refreshes the head and drops stale pages. Reset on a conversation change or when the refreshed head falls outside the loaded window. Server keys anchor scroll and request IDs settle pending sends.

## One history statement

Use `(conversation_id, created_at, sequence)` for `neo_conversation_asks` and `neo_publications`. For answers, materialize at most the newest 1,000 answered `neo_questions` keys from the partial `(answered_at, id)` index before testing membership. Keep the existing rule for standalone answers and parent-matter scope through `neo_matters`, including shared non-Neo-session answers. Keep the newest 30 eligible answers from that candidate window before applying the page cursor. The index walk therefore examines at most 1,000 recent answered keys even when the conversation has few matches. Older eligible answers can fall outside the window after heavy activity in other conversations. The card remains available from its existing detail view.

Project details for the selected page keys within that statement.

- For delivery, aggregate `neo_publications` reply references once for the page's human request IDs. Use indexed `sdk_messages` lookups by origin session and message UUID, falling back to the failed front-session message when the origin row is missing. Join `sessions` for processing state. For failed rows, join `neo_front_inputs` by conversation and request for `failure_reason`. Match the later `neo_conversation_asks` row by its stored `retryOf` in that conversation and verify its request ID with the existing retry-ID derivation before setting `supersededBy`. Preserve the existing requirement for a front-input row. Reuse the status formatter.
- For quotes, read source asks by publication origin and use `neo_questions`, `neo_todos`, and `neo_matters` for older question, todo, and matter quotes without stored excerpts. Read the answer preview's referenced `neo_todos` by ID and reuse the existing preview formatter.
- For images, gather `neo_conversation_ask_images` by conversation and request. For local staged videos, follow the selected asks' `retryOf` chains to their original request within the statement, stopping on missing links or cycles. Join `artifact_files` by the original message context and reuse its digest and receipt title for the video reference. Keep existing video authorization and defer file bytes until opened.

The SQL statement covers history keys and those display facts. `previewContext` keeps its existing async `artifact.file.get` lookup for asks that carry a preview reference. That operation performs additional reads, checks access and compares the snapshot digest before presenting the current title or stored fallback. Count it separately and include its latency in the page budget. Clients still make one timeline RPC for the page.

## Migration and performance

The union needs no row backfill or initial migration. A physical timeline table simplifies key lookup but needs a restartable backfill and transactional writes for new messages and answers. It also needs a way to reflect corrections, deletions, and changes to matter membership. Keep the indexed union. If answer or retry lookup misses the budget, inspect the query plan and measure a targeted index before reconsidering a table.

Set a **250 ms p95** target from daemon RPC receipt through response encoding on a standard 4-vCPU Linux CI runner with Bun 1.4.4. After 20 warm-ups, record 200 requests per direction (initial, older, forward) for each fixture and report the nearest-rank p95, sample count, and runner class. Use two fresh synthetic databases with 10,000 and 100,000 rows per kind. Include many foreign answers with few eligible in the candidate window, eligible answers just outside it, legacy rows, and pages with failed deliveries and preview or video references. Verify one timeline SQL statement per page, count preview lookups separately, and record query plans and latency with and without concurrent writes. Drive the real RPC and Web reader on current `dev` once wired. Use only synthetic data, including for any migration proof.

## PR split

1. Define the final response shape above and the indexed page-key query. Walk same-millisecond rows of all three kinds across page boundaries in both directions, using multiple IDs per kind and a page size that cuts through ties. Assert the exact order and zero skips or duplicates. Cover the 30-answer limit and 1,000-key window. Keep the incomplete RPC unregistered.

   Estimate: 7 files, 175 lines, 115 test lines.

2. Add delivery and quote projections to the statement. Verify failed sends, front-session fallback, retries outside the page, status parity, and legacy quotes.

   Estimate: 5 files, 185 lines, 130 test lines.

3. Project image and staged-video references and retain the authorized preview lookup. Verify legacy media and retry chains.

   Estimate: 5 files, 180 lines, 100 test lines.

4. Add the answer formatter's todo facts and register the complete RPC with the response shape fixed in PR 1. Verify SQL count, payload parity, and latency before clients switch.

   Estimate: 6 files, 170 lines, 110 test lines.

5. Switch Web to the timeline API. Keep existing placement for wakes, notices, and open questions. Opt out of the old answer snapshot field and keep legacy APIs for other callers.

   Estimate: 8 files, 190 lines, 120 test lines.

6. Switch iOS and Android in separate PRs after checking their call sites.

   Estimate: 4 files, 130 lines, 70 test lines per native client, pending call-site review.

7. Delete the old Web history merge in a separate PR if rollout leaves it reachable.

   Estimate: 4 files, 180 lines, 60 test lines.

Allow three to four engineering days for daemon and Web, plus half to one day per native client. Estimates use the measured 94-line page worker, 136-line status reader, 43-line refusal worker, 129-line answer read module, and the Web timeline projection and paging hooks. Keep each PR under 200 production lines. Split status from quotes if the status slice exceeds its budget.

[Answered-card design](./answered-card-records.md) · [Daemon page worker](../../packages/daemon/src/storage/repositories/neo-conversation-page-worker.ts#L27) · [Answer scope](../../packages/daemon/src/storage/repositories/neo-answered-card-read.ts#L11) · [Delivery facts](../../packages/daemon/src/lib/neo/message-status.ts#L26) · [Preview lookup](../../packages/daemon/src/lib/neo/preview-context.ts#L13) · [Video projection](../../packages/daemon/src/lib/neo/staged-video-projection.ts#L16) · [Web placement](../../packages/web/src/neo/public-conversation.ts#L118)
