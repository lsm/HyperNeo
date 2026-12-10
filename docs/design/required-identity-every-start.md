# Required provider, model and effort on every session start

Status: proposed. Follow-up to `required-provider-model-effort.md`; design only.
Investigation base: `52045e56e7001a9c9f9189a2f8fd639ab74a925a` (`origin/dev`, 2026-11-28).

## Evidence
- `requireStartIdentity` skips non-Neo callers and `checkPlan` (`packages/daemon/src/lib/drivers/work-operations.ts:672-682`); remote adapter discovery has the same exemptions (`:627-631`). Local and remote checks are therefore incomplete.
- Human `session.create` accepts partial config (`rpc-handlers/session-handlers.ts:188-214`). The new-chat form uses global/harness defaults (`packages/web/src/islands/SessionsPage.tsx:191-244`), and quick create sends no config (`packages/web/src/lib/default-commands.ts:23-36`).
- `createDriverSession` retries an unavailable implicit model with `newestAvailableModel` (`rpc-handlers/family-operations/drivers.ts:242-255`). The HyperNeo adapter's separate no-model resolver also serves coding candidate resolution (`neo/packs/runtime.ts:105-116`).

### Non-Neo `work.start` calls, last 30 days
Actual local MCP and typed-tool calls in current and archived Claude and Codex transcripts, 2026-10-29 through 2026-11-28, deduplicated by tool-call ID. The live DB was read-only and used only to resolve caller names; no DB copy. Its generic MCP audit contains no `work.start` entries.

| Caller session | Calls |
| --- | ---: |
| Chris | 0 |
| Jason (two sessions) | 0 |
| All other non-Neo sessions | 0 |
| **Total non-Neo** | **0** |

The same scan found 19 Neo calls, so the zero is not an empty-search result.

## Design
Reuse `workStartConfiguration.requireIdentity`; do not add a selection engine or another gate.
Every door must resolve a complete triple. Model and effort are explicit request data; provider may come from the request, the adapter's `fixedProvider` or the selected model's `catalogProvider`. These sources must agree. A provider missing after derivation, a conflict, or a missing model or effort rejects with `identity_required`.

### 1. Human-created app sessions
The new-chat form requires an explicit model and effort before Create is enabled. The selected model's catalog entry supplies its provider. Global settings, harness defaults and newest-available never fill these fields; only values the human previously selected in this form may be restored.
The quick-create command opens this form instead of creating an unconfigured session.
At the daemon boundary, `session.create` resolves the selected model's `catalogProvider`, then applies the same pure gate to provider, `config.model` and `config.thinkingLevel` (the effort field) before `SessionManager.createSession`. The UI sends the derived provider; another client may omit it only when the catalog supplies it. Other internal `SessionManager.createSession` callers are unchanged.

### 2. Non-Neo agents and plan checks
Remove the caller-role and `checkPlan` exemptions from `needsRemoteAdapter`, `admitRemoteStartIdentity` and `requireStartIdentity`. Every `work.start`, local or remote, Neo or non-Neo, ordinary or plan check, must resolve the complete triple before reuse or session creation. `admitRemoteStartIdentity` refuses every remote route without advertised identity facts before `requireStartIdentity` runs, so the latter's remaining `!route.identity` pass-through cannot forward such a route. Existing remote-caller authorization remains unchanged. Tool text no longer describes the requirement as Neo-only.

### 3. Delete the session-creation retry
Delete only `createDriverSession`'s `ModelUnavailableError` catch-and-retry. If a no-model caller still reaches it, the original error propagates and no newest-model session is created; explicitly selected unavailable models keep their existing error.
Keep the HyperNeo adapter's no-model branch and `resolveDefaultModel`: coding line resolution calls them directly with partial candidates (`neo/packs/coding/session-target.ts:34-40`, `stage-lines.ts:47`, `runtime.ts:105-116`) without creating a session. Slice 1 adds a regression pin preserving that candidate-resolution behavior for the later deletion.

## Slices
1. Wire uniform `work.start` admission, including local/remote `checkPlan` and non-Neo callers; pin coding candidate resolution.
2. Wire the human form, quick create and `session.create` admission together.
3. Delete the `createDriverSession` retry and its obsolete test.

Each wiring slice starts with failing admission tests and updates its user-facing text. The delete slice contains removals only.

## Acceptance
- Missing model or effort, an unresolved provider, or a provider conflict rejects each door before a session row or worker exists; a complete resolved triple still starts, including a plan check.
- The app cannot create from global/harness defaults or quick create; its request carries all three. An unavailable implicit default produces no newest-available retry session, while coding candidate resolution keeps its current default behavior.
- Run the repository verify skill for the UI form, a non-Neo MCP start and a `checkPlan` start.

No automatic model selection, cross-adapter equivalence, continuation-send changes or retrofitting of identities onto existing sessions.
