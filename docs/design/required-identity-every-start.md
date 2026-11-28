# Required provider, model and effort on every session start

Status: proposed. Follow-up to `required-provider-model-effort.md`; design only.
Investigation base: `52045e56e7001a9c9f9189a2f8fd639ab74a925a` (`origin/dev`, 2026-11-28).

## Evidence
- `requireStartIdentity` skips non-Neo callers and `checkPlan` (`packages/daemon/src/lib/drivers/work-operations.ts:672-682`); remote adapter discovery has the same exemptions (`:627-631`). Local and remote checks are therefore incomplete.
- Human `session.create` accepts partial config (`rpc-handlers/session-handlers.ts:188-214`). The new-chat form uses global/harness defaults (`packages/web/src/islands/SessionsPage.tsx:191-244`), and quick create sends no config (`packages/web/src/lib/default-commands.ts:23-36`).
- `createDriverSession` retries an unavailable implicit model with `newestAvailableModel` (`rpc-handlers/family-operations/drivers.ts:242-255`). The HyperNeo adapter has a second no-model default (`drivers/hyperneo-adapter.ts:925-934`).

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

### 1. Human-created app sessions
The new-chat form requires an explicit model and effort before Create is enabled. The selected model's catalog entry supplies its provider. Global settings, harness defaults and newest-available never fill these fields; only values the human previously selected in this form may be restored.
The quick-create command opens this form instead of creating an unconfigured session.
At the daemon boundary, `session.create` applies the same pure gate to `config.provider`, `config.model` and `config.thinkingLevel` (the effort field) before `SessionManager.createSession`. Missing values reject with `identity_required`; the server does not rely on the UI. Other internal `SessionManager.createSession` callers are unchanged.

### 2. Non-Neo agents and plan checks
Remove the caller-role and `checkPlan` exemptions from `needsRemoteAdapter`, `admitRemoteStartIdentity` and `requireStartIdentity`. Every `work.start`, local or remote, Neo or non-Neo, ordinary or plan check, must carry the complete triple before reuse or session creation. Existing remote-caller authorization remains unchanged. Tool text no longer describes the requirement as Neo-only.

### 3. Delete newest-available fallback
Delete `createDriverSession`'s `ModelUnavailableError` catch-and-retry. With every caller gated, also delete the HyperNeo adapter's unreachable no-model branch, its `resolveDefaultModel` dependency and `newestAvailableModel`. An unavailable explicitly selected model keeps the existing `ModelUnavailableError`; no session is created and no other model is tried.

## Slices
1. Wire uniform `work.start` admission, including local/remote `checkPlan` and non-Neo callers.
2. Wire the human form, quick create and `session.create` admission together.
3. Delete the unreachable newest-available/default-model paths and their tests.

Each wiring slice starts with failing admission tests and updates its user-facing text. The delete slice contains removals only.

## Acceptance
- Missing provider, model or effort rejects each door before a session row or worker exists; a complete valid triple still starts, including a plan check.
- The app cannot create from global/harness defaults or quick create; its request carries all three. An unavailable selected model produces no fallback session.
- Run the repository verify skill for the UI form, a non-Neo MCP start and a `checkPlan` start.

No automatic model selection, cross-adapter equivalence, continuation-send changes or retrofitting of identities onto existing sessions.
