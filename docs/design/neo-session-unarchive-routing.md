# Routed Neo session unarchive

Checked against dev 7a09908a0024. Closes #11945.

## Problem

`neo.session.archive` routes a `work.find` ref to a local driver or its owning daemon. `neo.session.unarchive` instead accepts only a local HyperNeo `sessionId`, so Neo cannot restore the other sessions it can archive, and sends paired-daemon users to the other UI.

## Driver support checked

- HyperNeo: yes. `SessionLifecycle.unarchive` already restores session and SDK state and recreates a missing owned worktree.
- Claude Code: yes. The pinned Claude Agent SDK exposes `getSessionInfo` and `unarchiveSession`; no Claude Desktop record is involved.
- Codex Desktop: yes. The Codex app-server protocol exposes `thread/unarchive` beside the `thread/archive` call already used.
- Copilot CLI: yes for HyperNeo-owned sessions. Archive is HyperNeo's atomic `record.archived` write, not a Copilot SDK mutation, so its inverse is valid.
- Claude Desktop: no confirmed mutation. Its helper exposes `archive_session`, not `unarchive_session`; changing only the SDK transcript would leave Desktop's `isArchived` record stale.
- Copilot Desktop: no confirmed mutation. The control channel implements `archive_workspace`; do not invent `unarchive_workspace` or write its read-only app database.
- Cursor/Cursor Desktop, Antigravity/Antigravity Desktop and Space: no unarchive capability in their adapter surfaces. Archived Cursor rows are discovery facts only.

## Contract and route

Add `unarchive` to `WorkVerb`, routed capabilities and `WorkAdapter`. Its value is `{ unarchived: boolean, worktreeBaseBranch?: string }`; `false` means already open, matching archive's idempotence. The adapter method takes only a ref and returns `Result<WorkUnarchived>`.

Change `neo.session.unarchive` to the same `{ ref: WorkRef }` input and routed-result shape as archive. Its pipeline keeps the user-or-bound-Neo admission, then uses `pickRoute('unarchive', ref, adapters)`. It does not need archive's `startedByUs` or live-todo guards: restore is non-destructive and today's local unarchive has neither guard.

A local route calls the adapter. A ref with `daemon` forwards `neo.session.unarchive` to that daemon with only `{ adapter, id }`, parses the same result schema, and returns `unreachable` for an old or malformed reply. Never fall back to treating a remote id as local.

Keep the human `session.unarchive` RPC unchanged. Its existing bridge wraps `sessionId` as `{ adapter: 'hyperneo', id }` and translates the routed result back to `UnarchiveSessionResponse`; existing web callers keep the same contract.

Implement the four supported routes only:

- HyperNeo delegates to the existing lifecycle and reports whether a transition occurred.
- Claude Code reads `getSessionInfo(ref.id)`, returns early when not archived, otherwise calls `unarchiveSession` with the recorded `cwd` when present.
- Codex Desktop returns early when open, otherwise calls `thread/unarchive` with `threadId`.
- Copilot CLI clears its owned record's archived flag through the same atomic save as archive and preserves the record mtime; history and state stay in place.

Unsupported adapters omit the capability and may provide a specific `unsupportedCapabilities.unarchive` explanation. Never write another application's database or metadata as a fallback. External-driver unarchive restores conversation state only; it does not recreate worktrees removed during archive. HyperNeo keeps its existing worktree restoration and rollback behavior.

## Chat header menu

The chat container's top-right menu currently disables Archive chat for an archived session, while only the sidebar exposes Unarchive. Under the existing `features.archive` gate, render Unarchive in place of Archive when archived; active chats keep the current item.

Add `handleUnarchive` and `unarchiving` to `useSessionActions`, then pass the callback and busy state through `ChatContainer` and `ChatHeader` to `ChatHeaderMenu`. The handler calls the existing `unarchiveSession(sessionId)` helper and keeps the sidebar's success, `worktreeBaseBranch` and error toast behavior. Add no RPC, confirmation modal or second daemon path.

## Neo guidance

Act only on an explicit human request. Find the session with `work.find` and `includeClosed: true`, then pass its complete ref unchanged, including `daemon`. Do not convert the ref to a session id.

Report `unarchived: false` as already open, and report `worktreeBaseBranch` when HyperNeo supplies it. On `unsupported`, tell the user to unarchive in the owning app; do not retry through another driver. On `unreachable`, name the owning daemon and do not claim whether state changed.

## Implementation and proof

Touch `drivers/types.ts`, `work-operations.ts`, the four supported adapters, `neo/session-unarchive-operation.ts`, the HyperNeo control registration, `rpc-handlers/operation-handlers.ts`, the unarchive/work.adapters tool prompts, and the four web files named above. Add no operation, table or duplicate archive-state record.

Unit tests cover caller admission, local and attached-daemon routing, idempotence, every supported driver's native call or owned-record write, unsupported refusals, and the unchanged human RPC response. Chat header tests cover archived Unarchive versus active Archive, callback wiring and busy state; hook tests cover RPC success and failure. Extend the existing session-unarchive journey to invoke Neo by ref and restore from the desktop header menu while retaining sidebar coverage on touch. Add driver-journey checks that archived state becomes visible as open and history remains, and test paired-daemon forwarding against the new contract and an old-daemon rejection.
