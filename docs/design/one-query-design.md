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

For forward pages use `>` in all three comparisons. Reduce the rank conditions before binding, so only a same-kind branch compares IDs. Use the ask sequence for the human branch and the publication sequence for the publication branch. Both are integers. Use the question ID with binary text ordering for the answer branch. The initial page has no cursor. Take `limit + 1` keys from each branch, normalize the shortlisted times to integer milliseconds, then merge and limit by the full tuple. Initial and older pages select newest first and return chronological order. Forward pages select oldest first. The extra row determines `hasMore`.

Append or prepend adjacent pages as returned. Existing events refresh the head or an affected page. Reconnect refreshes the head and drops stale pages. Reset on a conversation change or when the refreshed head falls outside the loaded window. Server keys anchor scroll and request IDs settle pending sends.

## One history statement

Use `(conversation_id, created_at, sequence)` for `neo_conversation_asks` and `neo_publications`. Store answer scope on `neo_questions` with a partial `(scope, answered_at DESC, id DESC)` index for answered cards. A standalone card uses its session. A matter card uses its parent's session when present and its own matter's session otherwise. Non-Neo sessions share a scope. Seek the newest 30 answers in the conversation scope and the newest 30 in the shared scope. Keep the newest 30 across both before applying the page cursor.

Project details for the selected page keys within that statement.

- For delivery, read reply status from the selected `neo_conversation_asks` row, which also stores the selected publication ID. Use indexed `sdk_messages` lookups by origin session and message UUID, falling back to the failed front-session message when the origin row is missing. Join `sessions` for processing state. For failed rows, join `neo_front_inputs` by conversation and request for `failure_reason`. Use the partial `idx_neo_conversation_asks_retry_of` index on `(conversation_id, json_extract(payload_json, '$.retryOf'))` for rows where that JSON field is present and non-null. Match the later retry by the original request ID and check its request ID against the existing retry-ID derivation before setting `supersededBy`. Preserve the existing requirement for a front-input row. Reuse the status formatter.
- For quotes, read source asks by publication origin and use `neo_questions`, `neo_todos`, and `neo_matters` for older question, todo, and matter quotes without stored excerpts.
- For answered cards, read the referenced `neo_todos` by ID and reuse the existing answer preview formatter. PR 4 owns this read.
- For images, gather `neo_conversation_ask_images` by conversation and request. For local staged videos, follow the selected asks' `retryOf` chains to the original request using the existing unique `(conversation_id, request_id)` index. Stop on missing links or cycles. Join `artifact_files` by the original message context and reuse its digest and receipt title for the video reference. Keep existing video authorization and defer file bytes until opened.

The SQL statement covers history keys and those display facts. `previewContext` keeps its existing async `artifact.file.get` lookup for asks that carry a preview reference. That operation performs additional reads, checks access and compares the snapshot digest before presenting the current title or stored fallback. Count it separately and include its latency in the 20 ms page budget. Clients still make one timeline RPC for the page.

## Migration and performance

The 2026-12-17 decision sets the full RPC target to 20 ms p95 and stores the lookup fields on the existing rows. The additive migrations introduce no tables. Backfill existing rows in restartable batches, with each batch committed before advancing. Measure upgrade time and writer lock on a synthetic fixture. Keep migrations behind green CI and activate the indexed reads only after the backfill completes.

Update scope in the same transaction when an answer or its ownership changes. Recompute affected cards when a matter moves sessions or changes parent, including cards that inherit a parent's changed session.

When a publication is inserted, edited, or deleted, update the asks named in its old and new `replyTo` in the same transaction, matching on conversation and request ID. A final answer takes precedence over an acknowledgment. Within each status, select the publication with the newest sequence. If the selected reply stops qualifying, choose the best surviving reply or clear the stored fields. When an ask arrives after its reply, reconcile it from existing publications in the ask's insert transaction. The write may scan replies in that conversation. The page reads the stored facts directly.

Require **p95 ≤ 20 ms** from daemon RPC receipt through response encoding, including authorized preview lookups, on a standard 4-vCPU Linux CI runner with Bun 1.4.4. After 20 warm-ups, record 200 requests per direction (initial, older, forward) on fresh synthetic databases with 10,000 and 100,000 rows per kind. Run every case with and without a concurrent synthetic writer. Report before and after nearest-rank p95 for the full RPC and the history statement, with sample counts and runner class. Verify one history statement per page and count preview lookups separately. Confirm the chronology and scope seeks in the query plan. Preserve the exact newest 30 eligible answers among newer foreign answers, including fixtures with fewer than 30 eligible answers. Also cover replies spread across a large conversation, late asks, edited or deleted replies, long retry chains, legacy rows, and pages with failed deliveries and preview or video references. Drive the real RPC and Web reader on current `dev` once wired. Use only synthetic data.

## PR split

1. Define the final response shape above and the indexed page-key query. Walk same-millisecond rows of all three kinds across page boundaries in both directions, using multiple IDs per kind and a page size that cuts through ties. Assert the exact order and zero skips or duplicates. Cover the 30-eligible-answer limit with newer foreign answers. Capture the branch plans on the large synthetic fixture. Keep the incomplete RPC unregistered.

   Estimate: 7 files, 175 lines, 115 test lines.

2. Add delivery and quote projections and the retry index. Verify failed sends, front-session fallback, indexed retry lookup outside the page, status parity, and legacy quotes. Check the covering reply plan on a large conversation.

   Estimate: 6 files, 195 lines, 135 test lines.

3. Project image and staged-video references and retain the authorized preview lookup. Verify legacy media and retry chains. Record the extra preview read count and latency.

   Estimate: 5 files, 180 lines, 100 test lines.

4. Land the answer-scope and ask reply facts as separate prerequisites within the production line budget. Add the answer formatter's todo facts and register the complete RPC with the response shape fixed in PR 1. Verify SQL count and payload parity. Require p95 ≤ 20 ms for each direction, fixture, and writer setting before clients switch.

   Estimate: 6 files, 170 lines, 110 test lines.

5. Switch Web to the timeline API. Keep existing placement for wakes, notices, and open questions. Opt out of the old answer snapshot field and keep legacy APIs for other callers. Drive the real Web reader and confirm the daemon stays at p95 ≤ 20 ms on the same synthetic fixtures.

   Estimate: 8 files, 190 lines, 120 test lines.

6. Switch iOS and Android in separate PRs after checking their call sites.

   Estimate: 4 files, 130 lines, 70 test lines per native client, pending call-site review.

7. Delete the old Web history merge in a separate PR if rollout leaves it reachable.

   Estimate: 4 files, 180 lines, 60 test lines.

Allow three to four engineering days for daemon and Web, plus half to one day per native client. Estimates use the measured 94-line page worker, 136-line status reader, 43-line refusal worker, 129-line answer read module, and the Web timeline projection and paging hooks. Keep each PR under 200 production lines. Split status from quotes if the status slice exceeds its budget.

[Answered-card design](./answered-card-records.md) · [Daemon page worker](../../packages/daemon/src/storage/repositories/neo-conversation-page-worker.ts#L27) · [Answer scope](../../packages/daemon/src/storage/repositories/neo-answered-card-read.ts#L11) · [Delivery facts](../../packages/daemon/src/lib/neo/message-status.ts#L26) · [Preview lookup](../../packages/daemon/src/lib/neo/preview-context.ts#L13) · [Video projection](../../packages/daemon/src/lib/neo/staged-video-projection.ts#L16) · [Web placement](../../packages/web/src/neo/public-conversation.ts#L118)
