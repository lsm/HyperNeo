# A smaller daemon with the same behaviour

Status: proposal, 2026-12-25, tracked in #14771 under epic #13825. Design only; no code in this PR. Measured on `dev` at `a03a4206e3`; steps 2 and 4 were checked again at `2d886f54f8` after review. Paths without a prefix are under `packages/daemon/src/`.

## The answer first

The goal is to take the daemon from about 250,000 production lines to about 150,000, with the same behaviour and the same features.

The slices below keep every feature and should end near 228,000 lines, about 21,000 fewer. That is a forecast from a small sample, not a proven floor: the code may shrink more or less than this. If an earlier, better trial held everywhere, the daemon would end near 205,000. No safe route to 150,000 is known today.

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
| Methods and functions nothing calls | 220 | The list in step 2; every tracked text file searched, then deleted in a trial |
| Blocks with the same structure | 2,526 | Syntax trees compared with names and values removed; counts every copy but one |
| Functions at least 70% alike | 973 | Partly the same code as the row above |
| Pipelines with a single plain step | 0 | 79 found, all kept; see step 4 |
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
   Estimate: 14 files, 1,705 lines, 0 test lines.
2. **Scripts only old reports mention**: `live-query-evaluation.ts`, `sdk-message-index-audit.ts`, `explain-sweep.ts`. Done in #14776. The reports, including their steps to reproduce, link to the last commit that has the scripts.
   Estimate: 3 files, 1,414 lines, 0 test lines.

Risk: very low. Someone may want to repeat a measurement; the script is in Git history.
Proof: `bun run check`, and a search for each file name.

### Step 2: delete code nothing calls (3 PRs)

Only the names listed here count. Each was searched as a whole word in every tracked text file: all packages, build scripts, workflows and `.claude/skills`. Outside its own declaration it appears only in tests and, for a few, in old documents. The search also covers calls by string, because the database gateway takes its method names from written lists (`storage/db-gateway/db-op.ts`).

Deleting all 29 in a trial removed 220 lines from 19 files, and the full type check passed. Tests were not run and the trial was not kept.

3. **Storage** (9 names).
   - `JobQueueRepository`: `rescheduleDelivery` (with the unused optional field in `lib/agent/rate-limit-manual-retry.ts`), `cancelForSession`
   - `Database`: `getShortIdAllocator`
   - `NeoMatterRepository`: `reopenRetiredQuestion`
   - `SDKMessageRepository`: `hasRecoveryInterceptedResultAfter`
   - `SessionEventSubscriptionRepository`: `referencesRepo`
   - `CompatStatement`: `sourceSQL`, `expandedSQL`, `setAllowBareNamedParameters`

   Estimate: 7 files, 53 lines, at least 16 test lines.
4. **Agent and session** (14 names).
   - `AgentSession`: `setRuntimeMcpServers`, `detachRuntimeMcpServer`, `onSlashCommandsFetched` (with its field in `QueryRunnerContext`)
   - `ContextTracker`: `shouldCompact`, `shouldCompactAt`
   - `DeliveryMetrics`: `recordFeed`, `forgetFeed`, `recordResidualWindow`
   - `MessageQueue`: `revokeDeliveredCompaction`
   - `QueryOptionsBuilder`: `setAskUserQuestionHook`
   - `SessionManager`: `interruptCachedProviderSessions`, `interruptProviderSessions`, `interruptProviderSessionsById`
   - `lib/agent/one-shot-model.ts`: `firstAssistantText`

   Estimate: 8 files, 119 lines, at least 126 test lines.
5. **`lib/` files** (6 names).
   - `lib/config-file.ts`: `diffConfig`
   - `ProviderCredentialManager`: `migrateFromEnv`
   - `lib/neo/reorganize-operation.ts`: `requireNeoAskProject`
   - `WebSocketServerTransport`: `broadcastToSession`, `canClientAccept`, `getClient`

   Estimate: 4 files, 48 lines, at least 22 test lines.

The test figure counts lines that name the deleted code. Most are mock entries or tests of the deleted code itself.

The first version of this plan counted 697 lines from a search that missed real callers. These stay:

- **Called from outside the searched packages**: `readReleaseBuildCommit`, used by `scripts/build-binary.ts` and the web build.
- **Called by verify journeys**: for example `getOverride` and `listForScope` of `McpEnablementRepository`.
- **Used by tests to check code that stays**: for example `McpImportService.refreshFromFile`, `waitForSuppressedResult`, `toldSince`, test reset functions and old migration steps.
- **Kept on purpose by #10599**: `relayNativeDesktopMessage`, `createInThreadAsrRelay`, `loadArtifactContextBinding`, `admitArtifactContext`.

Risk: low. Each PR repeats the search on fresh `dev` and drops any name that has gained a caller. A new name needs the same check before it counts.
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
14. **Coordinator agents**: coder, debugger and tester. Prompt text stays identical. Estimate: 4 files, 35 lines, 0 test lines.
15. **SDK message status reads**: reader and worker, and two blocks in the message repository. Estimate: 3 files, 30 lines, 0 test lines.
16. **Publication and conversation-ask repositories.** Estimate: 3 files, 25 lines, 0 test lines.

The other repeats are under about 20 lines each and are handled in step 5, when their file is open.

These copies differ on purpose. Where no test covers a difference yet, a test-only PR pins it before the merge:

- **Repository aliases (7).** `ref-facts` resolves an alias for every reference. `work-facts` does so only for `github.com` and returns no canonical address for an invalid URL.
- **Shared requests in flight (7).** `ref-facts` keys them `read:` or `refresh:`, so a read that may reuse a finished pull request never joins a forced refresh at that first step. `work-facts` has one key per URL, `request:<url>:status`.
- **Calendar ID (10).** Google accepts an optional `calendarId` for events. Outlook's strict schema has no such field and must keep rejecting it.
- **Operation names (9, 10, 13).** Each `defineOperation({ name: '…' })` stays written out in the source, because `scripts/check-operation-names.ts` reads it as text.

Risk: medium. Each PR lists every other difference between the copies and keeps it, or stops.
Proof: the tests of both sides unchanged, plus a verify journey through each caller for 7, 8 and 10.

### Step 4: keep one-step pipelines (no PRs)

In 79 places, in 55 files, a pipeline wraps one plain function. An earlier version of this plan called those functions directly and counted about 505 lines. That is dropped, and nothing is counted.

- 32 of them carry the name of an operation. The repository requires one pipeline per operation, and tests check that the operation enters it (`remaining-operation-pipelines.test.ts`, `work-adapters-pipeline.test.ts`).
- `neo.coding.result` also exposes its pipeline as `pipelineRunner`. A plain function there makes registration throw (`lib/neo/pack-runner.ts`).
- The other 47 are not proven safe. One may be proposed later in its own PR, if that PR shows that errors, timing and the order of effects stay the same.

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
| Step 2 | 246,018 |
| Step 3 | about 245,500 |
| Step 4 | no change |
| Step 5 at 7.2% | about 228,000 |
| Step 5 at the earlier trial's rates | about 205,000 |
| Goal | 150,000 |

The first version said 227,000. The difference is the savings in steps 2 and 4 that did not hold up. The last forecast uses 30% for repositories and 15% for the other source. Neither rate is proven to keep behaviour across the whole daemon. Reaching the goal would take about 40% of the source left after step 4.

New features are not in this forecast. Without a limit on growth the total will keep rising.

## Checkpoint

After steps 1 to 3 and the first 10 PRs of step 5, count again. Ten PRs cover about 25,000 lines, enough to replace the first sample with a better rate. Compare each PR with its own base, so that growth from other work is not mixed in.

- **At 15% or more**, continue and update the forecast.
- **Below 15%**, show the owner the measured rate and ask whether more of this work is worth it. At 7.2%, the other 87 PRs would remove about 15,600 lines.

This design keeps every feature and does not ask the owner to choose any to remove.
