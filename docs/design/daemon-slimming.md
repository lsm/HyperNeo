# A smaller daemon with the same behaviour

Status: proposal, 2026-12-25, tracked in #14771 under epic #13825. Design only; no code in this PR. Measured on `dev` at `a03a4206e3`. Paths without a prefix are under `packages/daemon/src/`.

## The answer first

The goal is to take the daemon from about 250,000 production lines to about 150,000, with the same behaviour and the same features.

The measurements do not support reaching 150,000 that way. The slices below should remove about 22,000 lines and end near 227,000. If an earlier, better trial held everywhere, they would end near 204,000. The rest of the gap, 54,000 to 77,000 lines, needs features to go, and only the owner can decide that.

So this plan does the safe part, measures again early, and brings the owner real numbers for the rest. It does not hide the gap by moving code to another package, turning code into JSON, or widening the line limit.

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

The epic was paused on 22 December with one conclusion: repeated structure was about 9,700 lines, and getting near 50% "needs whole features to go, which is a product decision". This design measured again and agrees.

Still open from that work: the remaining steps of [the daemon without Space](daemon-without-space.md). They move code and are tracked there.

## What is left to remove

| Kind | Measured | How |
|---|---:|---|
| One-off scripts that nothing runs | 3,125 | File names searched across the repository |
| Methods and functions no production code names | 697 | Every identifier in `daemon`, `space`, `cli`, `shared`, `messaging` and `prompts` |
| Blocks with the same structure | 2,526 | Syntax trees compared with names and values removed; counts every copy but one |
| Functions at least 70% alike | 973 | Partly the same code as the row above |
| Pipelines with a single plain step | 506 | 79 of 684 pipelines; lines around the step, not the step itself |
| Types with 80% or more of the same fields | 113 | 12 types |

These rows add up to about 3% of the daemon. The rest of the code is there once, and something uses it.

**Rewriting code in place.** Eight files between 150 and 400 lines were picked with a fixed random seed. Seven were rewritten and one, `lib/session/clone-operations.ts`, had nothing worth changing. Together they went from 2,057 to 1,909 non-blank lines: **7.2%**. The result passed the daemon type check, lint and the pipeline check. Tests were not run and the rewrites were not kept. The best file lost 12% and two lost under 3%. An earlier trial in #13825 saved 13% and 17% in two logic files and 30% in two repositories; that is where the better forecast comes from.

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
   Estimate: 14 files, 1,711 lines, 0 test lines.
2. **Scripts only old reports mention**: `live-query-evaluation.ts`, `sdk-message-index-audit.ts`, `explain-sweep.ts`. The reports link to the last commit that has them.
   Estimate: 3 files, 1,414 lines, 0 test lines.

Risk: very low. Someone may want to repeat a measurement; the script is in Git history.
Proof: `bun run check`, and a search for each file name.

### Step 2: delete code nothing calls (4 PRs)

3. **Storage.** Estimate: 11 files, 176 lines, at least 211 test lines.
4. **Agent and session.** Estimate: 12 files, 189 lines, at least 303 test lines.
5. **`lib/` files and MCP import.** Estimate: 15 files, 170 lines, at least 435 test lines.
6. **Providers, drivers and the small folders.** Estimate: 22 files, 162 lines, at least 474 test lines.

The test figure counts lines that name the deleted code. Most are entries in mocks; tests of the deleted code itself go too.

Not included, because #10599 kept them on purpose for tests that drive live steps: `relayNativeDesktopMessage`, `createInThreadAsrRelay`, `loadArtifactContextBinding`, `admitArtifactContext`. Reset functions for tests also stay.

Risk: low. The search is by name, so a method reached through a computed name would be missed. Before deleting, each name is also searched as text in every package and in `.claude/skills`.
Proof: type check, knip, the tests of the touched files, and the verify skill's daemon start.

### Step 3: merge real repeats (10 PRs)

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

Risk: medium. Copies that look the same may differ on purpose. Each PR lists every difference between the copies and keeps it, or stops.
Proof: the tests of both sides unchanged, plus a verify journey through each caller for 7, 8 and 10.

### Step 4: call one-step pipelines directly (4 PRs)

Superpipe is for paths with several steps ([ADR 0004](../adr/0004-superpipe-pipelines.md)). In 79 places it wraps one plain function and adds only a name, a list of inputs and a type cast. The function is called directly instead. Four more use a gate or an optional input and stay.

17. **Neo and packs.** Estimate: 23 pipelines, about 150 lines, 0 test lines.
18. **Repositories and storage.** Estimate: 20 pipelines, about 130 lines, 0 test lines.
19. **Connections and OXAP.** Estimate: 20 pipelines, about 130 lines, 0 test lines.
20. **Drivers, handlers and the rest.** Estimate: 16 pipelines, about 95 lines, 0 test lines.

They sit in 55 files. Risk: low. A synchronous pipeline must stay synchronous, and an asynchronous one must still turn a throw into a rejection.
Proof: `check:pipeline-ratchet` unchanged (it stayed at its baseline when four were removed in the trial), and the tests of the touched files.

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

The order puts code with clear inputs and outputs first and the busiest code last. Each PR, once its files are chosen, gives its own `Estimate:` line from a measured draft, as this repository requires; the table is a forecast from the 7.2% sample, not a promise.

Risk: medium, and highest in `lib/agent`, `lib/drivers` and `lib/neo`, where the order of writes and sends matters. A file changed by an open PR waits.
Proof: the tests of the touched files unchanged, and one verify journey through the folder's main path.

### Considered and left out

- **Removing pass-through methods** from the database, agent session and session manager classes. It saves at most 503 lines and, counted by method name, touches up to 1,200 calls in production code and 3,100 in tests.
- **Shorter pipeline syntax.** The lines around pipeline steps total 9,254, but a shorter form needs a change to superpipe and to ADR 0004. That is a separate decision.
- **Raising the oldest supported database** again. It stops some users from upgrading directly, so it is not a pure simplification.

## Forecast

| After | Lines |
|---|---:|
| Today | 249,357 |
| Step 1 | 246,232 |
| Step 2 | 245,535 |
| Step 3 | about 245,000 |
| Step 4 | about 244,500 |
| Step 5 at 7.2% | about 227,000 |
| Step 5 at the earlier trial's rates | about 204,000 |
| Goal | 150,000 |

New features are not in this forecast. Without a limit on growth the total will keep rising.

## Checkpoint and the decision for the owner

After steps 1 to 4 and the first 10 PRs of step 5, count again. Ten PRs cover about 25,000 lines, enough to replace the sample with a real rate.

- **At 15% or more**, continue and update the forecast.
- **Below 15%**, ask the owner before going on. At 7.2%, the other 87 PRs would remove only about 15,600 lines.

Then the owner chooses:

1. **Stop at the measured floor.** Recommended: it is the only choice that keeps every feature.
2. **Name features to remove.** For scale, by folder and file name without counting a file twice: the coding pack is 17,571 lines, GitHub events 7,611, Relay and pairing 7,311, Claude Desktop and Claude Code workers 7,054, Copilot 6,452, Codex workers 5,535, Google, Microsoft and MCP connections 4,537, and voice 2,314. Together they are 58,385 lines. Even removing all of them would leave about 169,000 lines at the 7.2% rate.

This design recommends no removals.
