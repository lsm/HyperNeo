# Routed Neo session unarchive

Checked against dev 7a09908a0024. Closes #11945.

## Problem

`neo.session.archive` routes a `work.find` ref to a local driver or its owning daemon. `neo.session.unarchive` instead accepts only a local HyperNeo `sessionId`, so Neo cannot restore the other sessions it can archive, and sends paired-daemon users to the other UI.

## Driver support checked

- HyperNeo: yes. `SessionLifecycle.unarchive` already restores session and SDK state and recreates a missing owned worktree.
- Claude Code: yes. The pinned Claude Agent SDK exposes `getSessionInfo` and `unarchiveSession`; no Claude Desktop record is involved.
- Codex Desktop: yes. The Codex app-server protocol exposes `thread/unarchive` beside the `thread/archive` call already used.
- Copilot CLI: yes for HyperNeo-owned sessions. Archive is HyperNeo's atomic `record.archived` write, not a Copilot SDK mutation, so its inverse is valid.
- Claude Desktop: yes. Its native `unarchive_session` tool checks the target's `isArchived` state and calls the Desktop session manager's `unarchiveSession`. Use the same neo-helper route as archive and require the Desktop record to reopen; never substitute an SDK-transcript-only write.
- Copilot Desktop: no confirmed mutation. The control channel implements `archive_workspace`; do not invent `unarchive_workspace` or write its read-only app database.
- Cursor/Cursor Desktop, Antigravity/Antigravity Desktop and Space: no unarchive capability in their adapter surfaces. Archived Cursor rows are discovery facts only.

## Contract and route

Add `unarchive` to `WorkVerb`, routed capabilities and `WorkAdapter`. Its value is `{ unarchived: boolean, worktreeBaseBranch?: string }`; `false` means already open, matching archive's idempotence. The adapter method takes only a ref and returns `Result<WorkUnarchived>`.

Change `neo.session.unarchive` to the same `{ ref: WorkRef }` input and routed-result shape as archive. Its pipeline keeps the user-or-bound-Neo admission, then uses `pickRoute('unarchive', ref, adapters)`. It does not need archive's `startedByUs` or live-todo guards: restore is non-destructive and today's local unarchive has neither guard.

A local route calls the adapter. A ref with `daemon` forwards `neo.session.unarchive` to that daemon with only `{ adapter, id }`, parses the same result schema, and returns `unreachable` for an old or malformed reply. Never fall back to treating a remote id as local.

Keep the human `session.unarchive` RPC unchanged. Its bridge must wrap `sessionId` as `{ adapter: 'hyperneo', id }` and translate the routed result back to `UnarchiveSessionResponse`, omitting the internal transition flag so existing web callers keep the same contract.

Implement the five supported routes only:

- HyperNeo extends the lifecycle's internal success result with `unarchived`: false for an already active session and true after a successful restore, decided inside `withSessionResources`. The adapter forwards that flag; no status pre-read or racing transition inference is allowed.
- Claude Code makes `find` truthful first: resolve candidate workspaces and use `getSessionInfo` with `dir` to set `WorkSummary.archived`, include archived candidates for `includeClosed` and id lookups, and never infer open from a missing or unreadable record. `unarchive` applies `resolveClaudeRef` with Desktop records before any mutation: an ambiguous registration is `unreachable`, and a Desktop-registered match returns `unsupported` directing Neo to the `claude-desktop` ref. For a CLI-owned ref, resolve its workspace through an explicit session-id transcript lookup with no modification-age cutoff; ordinary discovery keeps the 90-day scan. Return `not_found` when no workspace exists; then a missing scoped info record is `not_found`, a failed read is `unreachable`, only a found record with `archived !== true` returns already open, and an archived one is restored with `unarchiveSession` using the same `dir`.
- Claude Desktop returns early when open. Otherwise `unarchiveInApp` mirrors the helper archive pipeline: open neo-helper, send a request naming the session id, let the helper call native `unarchive_session`, then reread the Desktop record and confirm `isArchived` is false. Return `not_delivered` while unconfirmed. Add `unarchive_session` beside `archive_session` in the helper brief and add one unarchive-request prompt.
- Codex Desktop returns early when open, otherwise calls `thread/unarchive` with `threadId`.
- Copilot CLI clears its owned record's archived flag through the same atomic save as archive and preserves the record mtime; history and state stay in place.

Unsupported exclusive adapters omit the capability and may provide a specific `unsupportedCapabilities.unarchive` explanation. Copilot is the shared-adapter exception: `copilot-cli` advertises unarchive for HyperNeo-owned CLI records, and its implementation goes through `mutate(ref, 'unarchive', ...)`; a Desktop-owned ref therefore takes the existing `unsupported` refusal because the Desktop adapter does not list that capability. Never write another application's database or metadata as a fallback. External-driver unarchive restores conversation state only; it does not recreate worktrees removed during archive. HyperNeo keeps its existing worktree restoration and rollback behavior.

## Chat header menu

The chat container's top-right menu currently disables Archive chat for an archived session, while only the sidebar exposes Unarchive. Under the existing `features.archive` gate, render Unarchive in place of Archive when archived; active chats keep the current item.

Add `handleUnarchive` and `unarchiving` to `useSessionActions`, then pass the callback and busy state through `ChatContainer` and `ChatHeader` to `ChatHeaderMenu`. The handler calls the existing `unarchiveSession(sessionId)` helper and keeps the sidebar's success, `worktreeBaseBranch` and error toast behavior. Add no RPC, confirmation modal or second daemon path.

## Neo guidance

Act only on an explicit human request. Find the session with `work.find` and `includeClosed: true`, then pass its complete ref unchanged, including `daemon`. Do not convert the ref to a session id.

Report `unarchived: false` as already open, and report `worktreeBaseBranch` when HyperNeo supplies it. On `unsupported`, tell the user to unarchive in the owning app; do not retry through another driver. On `unreachable`, name the owning daemon and do not claim whether state changed.

## Implementation and proof

Touch `drivers/types.ts`, `work-operations.ts`, the five supported adapters, `session-lifecycle.ts`, `neo/session-unarchive-operation.ts`, the HyperNeo control registration, `rpc-handlers/operation-handlers.ts`, the Claude helper pipeline/brief/request, the unarchive/work.adapters tool prompts, and the four web files named above. Run `bun run api:surface` and commit the regenerated `api-surface.json` with the operation and capability schema changes. Add no operation, table or duplicate archive-state record.

Unit tests cover caller admission, local and attached-daemon routing, idempotence, every supported driver's native call or owned-record write, unsupported refusals, and the unchanged human RPC response. HyperNeo tests prove active versus restored transition flags come from the lifecycle lock. Claude Code tests cover archived discovery, `includeClosed`, missing workspace/info, failed reads, refusal before mutation for Desktop-registered refs, and an archived transcript older than 90 days discovered and restored through the uncapped explicit lookup. Copilot tests prove the shared `copilot-cli` capability restores an owned CLI record while a Desktop-owned ref refuses inside `mutate()`. Chat header tests cover archived Unarchive versus active Archive, callback wiring and busy state; hook tests cover RPC success and failure. Extend the existing session-unarchive journey to invoke Neo by ref and restore from the desktop header menu while retaining sidebar coverage on touch. Add a Claude Desktop helper journey that requires a fresh `isArchived: false` record and fails on an SDK-only change; add other driver-journey checks that archived state becomes visible as open and history remains. Test paired-daemon forwarding against the new contract and an old-daemon rejection.
