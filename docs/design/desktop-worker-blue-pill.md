# Desktop workers take the blue pill instead of compacting

Status: proposal, 2026-12-05. Design only; human sign-off is required before building.

## The idea

A desktop worker's context is mostly screenshots and tool calls. Compacting it is slow
and keeps little worth keeping. Instead, near a full context the worker writes a short
handoff note (a few hundred tokens: the task, where it got to, the next step), calls
`blue_pill(note)` and ends its turn. When the turn ends, the daemon saves the note,
clears the context itself (the model never types `/clear`) and resumes the same worker in
a fresh context with the original task plus the note.

Scope: HyperNeo desktop workers on the Claude Agent SDK harness. Other adapters and
harnesses keep today's behavior.

## Trigger: how the model knows it is nearly full

The model cannot see its token count; the daemon can. Every fifth streamed event
(`CONTEXT_REFRESH_EVENT_INTERVAL`) and every turn end already update `ContextInfo` and run
[`enforceContextBudget`](../../packages/daemon/src/lib/agent/context-budget-enforcement.ts)
from [`sdk-message-handler.ts`](../../packages/daemon/src/lib/agent/sdk-message-handler.ts).
For a desktop session (`toolProfile: 'desktop'`) that pipeline makes a different decision:

| Used share of the window | Action |
|---|---|
| ≥ 70% (notice), once per context | Enqueue a short notice on the session's message queue: "Context is 70% full. Finish the step you are on, then call `blue_pill` with a handoff note (task, where you got to, next step) and end your turn." |
| ≥ 85%, or fewer than 20,000 tokens left before auto-compaction, whichever comes first (gate), and no `blue_pill` yet | Set `gated` on the live session. From then on a `PreToolUse` hook denies every tool call except `blue_pill` before it runs, with the reason "Context is nearly full. Call blue_pill with your handoff (task, progress, next step) before any other tool." The model sees that as the tool result and writes its own note. |

The model chooses the moment inside that window: it finishes its current step and writes
the note while it still has the context to write a good one. It may also call `blue_pill`
earlier; the desktop worker prompt gets one line saying the tool exists and what the note
holds. If it ignores the notice, the gate leaves it no other move: the next tool call is
refused, and the only call that runs is `blue_pill`. The daemon never writes the note.
"Before auto-compaction" means the reported auto-compact threshold
(`ContextInfo.sdkAutoCompactThreshold`, else `autoCompactThreshold`): the gate engages
once `totalUsed` is within 20,000 tokens of it, so it always lands before the SDK
compacts. That compaction stays only as the backstop for a single turn that runs past the
window.

The gate is one in-process `PreToolUse` callback added to desktop sessions in
`query-options-builder.ts`, next to the existing Bash-scope deny hook (`bash-scope.ts`).
It reads `gated` and the tool name; nothing else. A spike on the same Claude agent loop
(five runs, Opus, Sonnet and Haiku 5.5, a synthetic desktop task, gate only, no notice)
showed the model calling `blue_pill` in its first response after the denial every time,
with a note holding the task, exact progress, the fact that the blocked step did not run
and the next step, and making no further tool calls.

The decision is one desktop gate in `decideContextBudgetCompaction`'s pipeline
(`context-budget-decision.ts`), placed right after `gateNoWindow` and before
`gatePercentDisabled`, the cooldown and the compacting gates. `ContextBudgetInput` gains
`desktop`, `noticed` and `gated`; for a desktop session the gate always concludes
(`notice`, `gate` or `none`), so `/compact` is never chosen for it. `enforceContextBudget`
passes those fields in, so every caller gets the same decision, and its
`providerSkipsEnforcement` no longer skips desktop sessions on providers in
`NATIVE_CONTEXT_WINDOW_PROVIDER_IDS`. `noticed` and `gated` are flags on the live session,
reset by the fresh context.

The thresholds (70% notice; 85% or 20,000 tokens before auto-compaction for the gate) are
the human's decision.

## `blue_pill(note)`

One operation, `context.self.handoff { note }`, exposed to desktop workers as the MCP tool
`blue_pill` through the same name map as the self-wake tools (`DESKTOP_SELF_WAKE_TOOLS` in
[`worker-profile.ts`](../../packages/daemon/src/lib/desktop/worker-profile.ts) and the
desktop branch of [`mcp-server.ts`](../../packages/daemon/src/lib/operations/mcp-server.ts)).
The caller must be a started local HyperNeo worker, as for `schedule.self.*`; the tool
always acts on the caller. It saves the note (1–4,000 characters) as `pendingHandoff` in
the session's existing `metadata` JSON before it returns "Saved. End your turn now; you will continue in a fresh context."

At the end of that turn the daemon:

1. Runs the existing
   [`AgentSession.startFreshContext()`](../../packages/daemon/src/lib/agent/agent-session.ts),
   which Neo's restart already uses.
2. Enqueues one resume message: the original task, the note under a "Handoff from your
   earlier context" heading, and "Take a screenshot first and check whether your last
   action finished."
3. Removes `pendingHandoff`.

The original task is the brief of the worker's current todo, found with
`todoWorkerReportTarget(db, sessionId)` (the lookup the `report` tool uses) and rebuilt by
the dispatch code in `todo-runner.ts`; a worker without a todo uses its session's first
message. If the daemon restarts before step 3, a session that loads with `pendingHandoff` runs the
steps again. No compaction runs on this path.

The other place a desktop worker is compacted today is `compactBeforeReuse`, before an
idle worker takes a new todo (`todo-runner.ts`, `work-operations.ts`). For these desktop
sessions that path runs `startFreshContext()` instead, with no note, because a new todo is
a new job; the session id and todo binding stay as they are.

## Identity stays the same

`startFreshContext` keeps the HyperNeo session id and rotates only the SDK conversation,
recording the old one in `pastSdkSessionIds` and carrying the cost baseline forward. The
`work_started_sessions` row, the todo's worker binding, the worktree, self-wake schedules
and the chat stay the same; the resume message shows as a divider in the chat.

## Out of scope

Claude Desktop and Codex Desktop run no desktop workers, and the daemon cannot clear their
conversations. HyperNeo sessions on the Codex (OXAP) harness report their own window and
compact themselves (`agentReportsWindow`), and OXAP has no per-call pre-tool decision the
daemon could use for the gate. None of them get `blue_pill`.

## Build

One PR (~150 production lines): the operation and tool, the prompt line, the desktop
decision, the `PreToolUse` gate and the turn-end reset. It adds a verify journey: a desktop worker on a test
daemon with low thresholds shows the notice, a denied tool call, the `blue_pill` call, the fresh context and
the same todo continuing in the same session.
