# A smaller daemon with the same behaviour

Status: proposal, 2026-12-25, tracked in #14771 under epic #13825. Design only; no code in this PR. Measured on `dev` at `a03a4206e3`; revised after review. Paths without a prefix are under `packages/daemon/src/`.

## The answer first

The goal is to take the daemon from about 250,000 production lines to about 150,000, with the same behaviour and the same features.

The slices below remove no feature and should end near 228,000 lines, about 21,000 fewer. That is an estimate from a small sample, not a floor: the code may shrink more or less than this. If an earlier, better trial held everywhere, the daemon would end near 205,000. No safe route to 150,000 is known today. The owner has also chosen seven features to remove. That is separate work and is not in this estimate.

So this plan does the safe part and measures again early. It does not hide the gap by moving code to another package, turning code into JSON, or widening the line limit.

## Baseline

**249,357 lines of code**, in 1,481 files. Counted with `cloc` 2.06: blank lines and comments are left out.

Counted: tracked `.ts`, `.js`, `.mjs`, `.cjs` and `.sh` files in `packages/daemon`. Not counted: anything under `tests/`, `__tests__/` or `fixtures/`, `*.test.*`, `*.spec.*`, JSON (including the schema snapshots) and Markdown. No TypeScript file in the package is generated. `packages/space` and `packages/shared` are separate packages and are not part of this number.

| Where | Files | Lines |
|---|---:|---:|
| `lib/neo` without packs | 211 | 35,694 |
| `lib/neo/packs` (coding is 17,571) | 149 | 19,571 |
| `lib/drivers` | 135 | 29,923 |
| `storage/repositories` | 212 | 29,740 |
| `lib/agent` | 92 | 25,778 |
| `lib/providers` | 75 | 15,458 |
| files directly in `lib/` | 78 | 11,815 |
| `storage` outside repositories, schema and gateway | 49 | 8,726 |
| `lib/rpc-handlers` | 36 | 8,555 |
| `lib/external-events` | 38 | 7,611 |
| `lib/session` | 25 | 4,990 |
| `lib/connections` | 28 | 4,537 |
| `lib/oxap` | 20 | 3,971 |
| the other 33 folders and `app.ts`, `config.ts` | 296 | 34,876 |
| **`src` total** | **1,444** | **241,245** |
| `packages/daemon/scripts` | 33 | 7,752 |
| `main.ts`, test configs, Claude Desktop bridge hook | 4 | 360 |

The daemon also grows quickly. Non-blank lines went from 280,905 on 1 December to 328,475 on 22 December, about 2,300 a day after deletions. At that speed, everything in this plan is replaced in about ten days.

## What is already done

Epic #13825 started on 18 December with the goal of halving the daemon. It took `src` from about 344,100 lines to 258,257, counting blank lines.

- **Old migrations deleted** (#14682, #14736). The largest part, and it cannot be repeated without raising the oldest supported database again.
- **Space code moved** to `packages/space` (#14434 to #14605, #14659). About 25,900 lines in the first round alone. This made the daemon smaller, not the repository.
- **Dead code deleted**: the first GitHub service (#14298 to #14310), the Git panel (#14312), code that nothing calls (#14263, #14268) and code that only tests reached (#14288, #14290, #14292). Earlier rounds did the same (#10589, #10599).
- **Repeated code shared**: provider keys, model lists and turn flow (#14270 to #14282), MCP server rows (#14320).

The epic was paused on 22 December with one conclusion: repeated structure was about 9,700 lines, and getting near 50% "needs whole features to go, which is a product decision". This design measured the repeats again and also found few. That does not show how far other simplification can go.

Still open from that work: the remaining steps of [the daemon without Space](daemon-without-space.md). They move code and are tracked there.

## What is left to remove

| Kind | Measured | How |
|---|---:|---|
| One-off scripts that nothing runs | 3,119 | File names searched across the repository |
| Methods and functions nothing calls | 450 | The 39 names in step 2, with the code only they use; deleted in a trial |
| Blocks with the same structure | 2,526 | Syntax trees compared with names and values removed; counts every copy but one |
| Functions at least 70% alike | 973 | Partly the same code as the row above |
| Pipelines with a single plain step | 91 | 20 of 79; the other 59 stay, see step 4 |
| Types with 80% or more of the same fields | 113 | 12 types |

These rows add up to about 3% of the daemon. They count dead and repeated code only, so they do not limit what a rewrite can save.

**Rewriting code in place.** Eight files between 150 and 400 lines were picked with a fixed random seed. Seven were rewritten and one, `lib/session/clone-operations.ts`, had nothing worth changing. Together they went from 2,057 to 1,909 non-blank lines: **7.2%**. The result passed the daemon type check, lint and the pipeline check. Tests were not run and the rewrites were not kept. The best file lost 12% and two lost under 3%. Files of that size hold 73,954 of the 241,245 source lines, so smaller and larger files are not sampled yet. An earlier trial in #13825 saved 13% and 17% in two logic files and 30% in two repositories; that is where the better forecast comes from.

## Rules for every slice

- One PR has one purpose, comes from fresh `dev`, and builds and passes alone. No stacked PRs.
- Nothing observable changes: results, error and log text, SQL results, transaction boundaries, order of effects, RPC and event names, operation schemas, prompts.
- Behaviour tests stay as they are. A test may change only if it names deleted code or checks source text.
- If the code being changed is poorly covered, a separate PR adds tests first, and they pass on the old code.
- The PR shows the line count before and after with the method above. If a slice saves less than half its estimate, stop and say so in the PR.
- These do not count as savings: moving code, JSON or generated files, a wider line limit, denser formatting, and shorter names.
- A slice is done when CI is green on the final head, the tests of the touched files pass, and the named journey from the verify skill passes on a real isolated daemon.

## Slices

"Lines" is the net drop in production lines.

### Step 1: delete one-off scripts (2 PRs)

They are measurement tools whose results are already written up. The product never runs them. Kept: `decision-pipeline.ts` (ADR 0004 cites it), `delivery-latest-job.ts` and the live-scale regression, which are in use, `space-task-feeds.ts` (ADR 0008 judges its steps 7 and 8 with it, and they are not done), and every relay check script.

1. **Scripts nothing mentions**: `benchmark/graph-tools/`, `daemon-embed-lag.sh`, `job-queue-cleanup.ts`, `live-query-hash.ts`, `statement-caching.ts`, `turn-embedding-loop-lag.ts`, `compare-neo-prompt-text.ts`, `measure-worker-messages.ts`.
   Done in #14777: 14 files, 1,705 lines, 0 test lines.
2. **Scripts only old reports mention**: `live-query-evaluation.ts`, `sdk-message-index-audit.ts`, `explain-sweep.ts`. Done in #14776: 3 files, 1,414 lines, 0 test lines. The reports, including their steps to reproduce, link to the last commit that has the scripts.

Risk: very low. Someone may want to repeat a measurement; the script is in Git history.
Proof: `bun run check`, and a search for each file name.

### Step 2: delete code nothing calls (4 PRs)

Only the 39 names in the [appendix](#appendix-names-to-delete-in-step-2) count. The first version of this plan counted 697 lines in 60 files from a search that missed real callers; that number is withdrawn.

Each name was searched in every tracked file: all packages, build scripts, workflows and `.claude/skills`. Words inside strings count as uses, because the database gateway and the job queue call methods by string. Apart from its own declaration and code deleted with it, each name appears only in tests and documents. Deleting all of them in a trial removed 450 lines from 28 files (`tool-default-transition.ts` also changes, without losing a line) and passed type checks, lint and knip. Tests were not run and the trial was not kept.

3. **Storage** (9 names). Estimate: 7 files, 79 lines, at least 101 test lines.
4. **Agent and session** (16 names). Estimate: 8 files, 129 lines, at least 125 test lines.
5. **`lib/` files and MCP import** (8 names). Estimate: 7 files, 180 lines, at least 62 test lines.
6. **Providers, drivers and the small folders** (6 names). Estimate: 6 files, 62 lines, at least 17 test lines.

- **135 of the 450 lines have a condition.** They are `refreshFromFile` and the write path only it uses. Its tests also check MCP import code that stays, so they must move to `refreshAll` before it is deleted. The moved tests must still prove two things: default settings change in one transaction and roll back on failure (`mcp-import-defaults.test.ts`), and the first sweep renames an old row with a bare name but keeps its ID and enabled state (`mcp-import-service.test.ts`). That old row is written directly to the database, not made by an import. Without this part, step 2 is 38 names, 26 files and 315 lines.
- **`cancelForSession` also has a condition.** Its test in `message-delivery-v2.test.ts` is the one that checks that pending and claimed jobs are both removed and another session's job stays. Those checks must run through `cancelForSessionWithMessages` before the wrapper is deleted.
- **Other tests move first too:** those of `shouldCompact`, `setAskUserQuestionHook` and the three `interrupt…` methods, where they check code that stays.
- **These stay although only tests name them:** methods that tests use to check live behaviour (for example `detachRuntimeMcpServer` and `hasRecoveryInterceptedResultAfter`), test reset functions, old migration steps, callbacks that a library calls, and the four functions #10599 kept on purpose.

Each PR repeats the search on fresh `dev` and drops any name that has gained a caller. The trial also lowered the `outside` count of `check:pipeline-ratchet` from 707 to 705, so the PRs update that baseline.

Risk: low. A method name built at run time would be missed.
Proof: type check, knip, the tests of the touched files, and the verify skill's daemon start.

### Step 3: merge real repeats (10 PRs, after tests that pin the differences)

A shared helper needs lines too, so these count on saving about 60% of the repeated lines.

7. **Coding pack fact readers**: `ref-facts`, `work-facts` and the four `*-facts-db.ts` files. Estimate: 7 files, 115 lines, 0 test lines.
8. **Bridge servers**: request parsing and error replies shared by the Copilot, Ollama, chat and responses bridges. Estimate: 6 files, 75 lines, 0 test lines.
9. **Neo operation definitions** in `matter-record-operations`, `todo-operations`, `question-operations`, `operations` and `memory-operations`. Estimate: 5 files, 65 lines, 0 test lines.
10. **Google and Outlook** calendar operations and sign-in. Estimate: 5 files, 50 lines, 0 test lines.
11. **GitHub event extension**: three copies of one block and two of another. Estimate: 1 file, 50 lines, 0 test lines.
12. **Provider classes**: MiniMax and OpenRouter, then Copilot, Anthropic and Codex. Estimate: 6 files, 45 lines, 0 test lines.
13. **Scheduler operation definitions.** Estimate: 1 file, 35 lines, 0 test lines.
    Stopped, no code change. Measured at `659b8bab4b`, `lib/scheduler/operations.ts`, 394 non-blank lines. A helper for the result schema, policy and `execute` of its seven definitions gives 379, but `check:pipeline-ratchet` can no longer read them (unreadable 4 to 11). Sharing only the caller check and the failure schema gives 391 and passes.
14. **Coordinator agents**: coder, debugger and tester. Prompt text stays identical. Estimate: 4 files, 35 lines, 0 test lines.
15. **SDK message status reads**: reader and worker, and two blocks in the message repository. Estimate: 3 files, 30 lines, 0 test lines.
16. **Publication and conversation-ask repositories.** Estimate: 3 files, 25 lines, 0 test lines.

The other repeats are under about 20 lines each and are handled in step 5, when their file is open.

These copies differ on purpose. Where no test covers a difference yet, a test-only PR pins it before the merge:

- **Repository aliases (7).** `ref-facts` resolves an alias for every reference. `work-facts` does so only for `github.com` and returns no canonical address for an invalid URL.
- **Shared requests in flight (7).** `ref-facts` keys them `read:` or `refresh:`, so a read that may reuse a finished pull request never joins a forced refresh at that first step. `work-facts` has one key per URL, `request:<url>:status`, and then `<url>:status` for the canonical address.
- **Calendar ID (10).** Google accepts an optional `calendarId` for events. Outlook's strict schema has no such field and must keep rejecting it.
- **Operation names (9, 10, 13).** Each `defineOperation({ name: '…' })` stays written out in the source, because `scripts/check-operation-names.ts` reads it as text.

Risk: medium. Each PR lists every other difference between the copies and keeps it, or stops.
Proof: the tests of both sides unchanged, plus a verify journey through each caller for 7, 8 and 10.

### Step 4: call 20 one-step pipelines directly (optional, last, 1 PR)

In 79 places, in 55 files, a pipeline wraps one plain function. The first version of this plan called all of them directly and counted about 505 lines. Checked one by one, 59 have to stay:

- **32 named operations.** The repository requires one pipeline per operation, and tests check that some of them enter it (`remaining-operation-pipelines.test.ts`, `work-adapters-pipeline.test.ts`). For `neo.coding.result`, a plain function would also make registration throw (`lib/neo/pack-runner.ts`).
- **17 that write to the database.** Outside a pipeline these writes fail `check:pipeline-ratchet`.
- **10 business paths** that are asynchronous or write indirectly. A direct call could change how errors arrive or the order of effects.

The other 20 are synchronous decisions or calculations that do not write:

17. **One-step decisions**: 5 in Neo packs (33 lines), 4 in storage (21), 8 in OXAP (25) and 3 in agent and drivers (12). Estimate: 17 files, 91 lines, 0 test lines.

This saves little, so it comes after step 5 or not at all. Before it starts, confirm that a direct call to a one-step pure function fits [ADR 0004](../adr/0004-superpipe-pipelines.md).

Risk: low. One result changes from `undefined` to `null` (`sdkSideBodyStartup`); both callers treat them the same. Prompt text stays identical.
Proof: type check, `check:pipeline-ratchet` unchanged, and the tests of the touched files. A trial passed the first two; tests were not run.

### Step 5: rewrite in place, folder by folder (about 97 PRs)

Each PR takes related files in one folder, about 2,500 lines of source, and saves about 180. What it does: replace long `if` chains with a lookup, merge equal branches and repeated replies, drop needless wrappers and casts, and fold small repeats inside the folder. It does not change module boundaries.

| Folder | PRs | Lines |
|---|---:|---:|
| `lib/rpc-handlers` | 3 | 620 |
| `lib/providers` | 6 | 1,110 |
| `storage/repositories` | 12 | 2,140 |
| `storage` | 4 | 630 |
| files directly in `lib/` | 5 | 850 |
| `lib/connections`, `lib/oxap`, `lib/desktop` | 5 | 850 |
| `lib/external-events` | 3 | 550 |
| `lib/drivers` | 12 | 2,150 |
| `lib/session`, `lib/agent` | 12 | 2,220 |
| `lib/neo/packs` | 8 | 1,410 |
| `lib/neo` | 14 | 2,570 |
| all other folders, grouped | 13 | 2,280 |

The first 10 PRs are a sample: they cover small files (under 150 lines), large files (over 400), repositories, and code in `lib/agent`, `lib/drivers` or `lib/neo` that writes and sends. After that, code with clear inputs and outputs comes first and the busiest code last. Each PR, once its files are chosen, gives its own `Estimate:` line from a measured draft, as this repository requires; the table is a forecast from the 7.2% sample, not a promise.

Risk: medium, and highest in `lib/agent`, `lib/drivers` and `lib/neo`, where the order of writes and sends matters. A file changed by an open PR waits.
Proof: the tests of the touched files unchanged, and one verify journey through the folder's main path.

### Considered and left out

- **Removing pass-through methods** from the database, agent session and session manager classes. It saves at most 503 lines and, counted by method name, touches up to 1,200 calls in production code and 3,100 in tests.
- **Shorter pipeline syntax.** The lines around pipeline steps total 9,254, but a shorter form needs a change to superpipe and to ADR 0004. That is a separate decision.
- **Raising the oldest supported database** again. It stops some users from upgrading directly, so it is not a pure simplification.

## Forecast

| After | Lines |
|---|---:|
| Baseline | 249,357 |
| Step 1 | 246,238 |
| Step 2 | 245,788 |
| Step 3 | about 245,300 |
| Step 5 at 7.2% | about 228,000 |
| Step 5 at the earlier trial's rates | about 205,000 |
| Step 4, if done | 91 fewer |
| Goal | 150,000 |

The first version said 227,000. The difference is mostly step 4, which now saves 91 lines instead of about 505, and step 2, which saves 450 instead of 697. The last forecast uses 30% for repositories and 15% for the other source. Neither rate is proven to keep behaviour across the whole daemon. Reaching the goal would take about 40% of the source left after step 3.

New features are not in this forecast. Without a limit on growth the total will keep rising.

## Checkpoint

After steps 1 to 3 and the first 10 PRs of step 5, count again. Ten PRs cover about 25,000 lines, enough to replace the first sample with a better rate. Compare each PR with its own base, so that growth from other work is not mixed in.

- **At 15% or more**, continue and update the forecast.
- **Below 15%**, show the owner the measured rate and ask whether more of this work is worth it. At 7.2%, the other 87 PRs would remove about 15,600 lines.

## Features the owner chose to remove

On 25 December the owner chose to remove the Git history of Neo's home folder, `@` file suggestions in the message box, importing MCP servers from Claude's configuration, rewinding a chat and its files, copying a session, coordinator mode inside a session, and the plugin bridge for Claude Desktop (about 1,001 lines). Talking to other people's Neo and extending Neo's rules with your own files stay.

The seven add up to about 5,950 lines by a separate estimate. Each removal gets its own plan, and its savings are not in the forecast above. Two slices overlap: `refreshFromFile` in slice 5 goes with the MCP import, and slice 14 is dropped if coordinator mode goes first.

## Appendix: names to delete in step 2

"With it" is code that only the deleted name uses.

| Slice | File | Names | With it |
|---:|---|---|---|
| 3 | `storage/index.ts` | `getShortIdAllocator` | the allocator field and its setup |
| 3 | `lib/short-id-allocator.ts` | `getCounter` | the whole file; the table stays |
| 3 | `storage/repositories/job-queue-repository.ts` | `cancelForSession`, `rescheduleDelivery` | an optional field in `lib/agent/rate-limit-manual-retry.ts` |
| 3 | `storage/repositories/neo-matter-repository.ts` | `reopenRetiredQuestion` | |
| 3 | `storage/repositories/session-event-subscription-repository.ts` | `referencesRepo` | |
| 3 | `storage/sqlite-node.ts` | `sourceSQL`, `expandedSQL`, `setAllowBareNamedParameters` | |
| 4 | `lib/agent/agent-session.ts` | `setRuntimeMcpServers`, `getFirstMessageReceived`, `onSlashCommandsFetched` | a declaration in `lib/agent/query-runner.ts` |
| 4 | `lib/agent/context-tracker.ts` | `shouldCompact`, `shouldCompactAt` | `COMPACTION_THRESHOLD` |
| 4 | `lib/agent/message-delivery-metrics.ts` | `recordFeed`, `forgetFeed`, `recordResidualWindow` | `recentFeeds` and two limits; the snapshot fields stay, so its output does not change |
| 4 | `lib/agent/message-queue.ts` | `revokeDeliveredCompaction` | |
| 4 | `lib/agent/one-shot-model.ts` | `firstAssistantText` | |
| 4 | `lib/agent/query-options-builder.ts` | `setAskUserQuestionHook` | the field it sets |
| 4 | `lib/session/session-manager.ts` | `initializeSessionWorkspace`, `interruptCachedProviderSessions`, `interruptProviderSessions`, `interruptProviderSessionsById`, `getTotalSessions` | `listCachedProviderSessionIds` |
| 5 | `lib/mcp/mcp-import-service.ts` | `refreshFromFile` | `persistFileEntries`, and the `file` method in `mcp-import-persistence.ts` and `tool-default-transition.ts` |
| 5 | `lib/config-file.ts` | `diffConfig` | |
| 5 | `lib/file-index.ts` | `invalidateAll` | |
| 5 | `lib/file-manager.ts` | `getWorkspacePath` | |
| 5 | `lib/internal-event-bus.ts` | `getHandlerCountForNamespace` | `getHandlerCountForSession` |
| 5 | `lib/websocket-server-transport.ts` | `getClient`, `broadcastToSession`, `canClientAccept` | |
| 6 | `lib/providers/context-manager.ts` | `buildSdkOptions` | its declaration in `packages/shared` |
| 6 | `lib/drivers/codex-app-server.ts` | `selectConfiguration` | its type; the adapter calls `selectCodexConfiguration` directly |
| 6 | `lib/credentials/provider-credential-manager.ts` | `migrateFromEnv` | |
| 6 | `lib/neo/reorganize-operation.ts` | `requireNeoAskProject` | three types only it uses |
| 6 | `lib/rpc-handlers/index.ts` | `defaultNeoSession`, `neoChanged` | their declarations in `family-operations/context.ts` |
