# Desktop workers take the blue pill instead of compacting

Status: proposal, 2026-12-05. Design only; human sign-off is required before building.

## The idea

A desktop worker's context is mostly screenshots and tool calls. Compacting it is slow
and keeps little worth keeping. Instead, near a full context the worker writes a short
handoff note (a few hundred tokens: the task, where it got to, the next step) and calls
one MCP tool, `blue_pill(note)`. The daemon saves the note, clears the session's context
itself (the model never types `/clear`), and resumes the same worker in a fresh context
with the original task plus the note.

## Trigger: how the model knows it is nearly full

The model cannot see its own token count. The daemon can: every streamed event and every
turn end already updates `ContextInfo` and runs
[`enforceContextBudget`](../../packages/daemon/src/lib/agent/context-budget-enforcement.ts)
(called from
[`sdk-message-handler.ts`](../../packages/daemon/src/lib/agent/sdk-message-handler.ts),
reasons `event-tick` and `turn-end`). That pipeline today enqueues a compaction at the
threshold. For a session with `toolProfile: 'desktop'` it does two different things:

| Used share of the window | Action |
|---|---|
| ≥ 70% (notice), once per context | Enqueue a short notice through the session's message queue, the same path that delivers a human message mid-turn: "Context is 70% full (140k of 200k). Finish the step you are on, then call `blue_pill` with your handoff note: the task, where you got to, the next step. Don't start a long action first." |
| ≥ 85% (hard fallback) and no `blue_pill` yet | The daemon takes the pill itself: interrupt the turn, use the worker's last visible assistant text (up to 2,000 characters) as the note, prefixed "The worker did not write a handoff note; its last message was:". |

The model decides *when* inside that window: it finishes the current click or step and
writes the note while it still has the context to write a good one. It may also call
`blue_pill` earlier on its own; the desktop worker prompt gets one line saying the tool
exists and what the note should hold. The hard fallback never calls a model, so it stays
fast; it is only a floor, not the normal path.

The decision stays one pure function: `decideContextBudgetCompaction` gains a desktop
branch returning `notice`, `pill` or `none`. The existing cooldown keys stop a repeat
notice; a fresh context re-arms it. Two adjustments make the daemon, not the SDK, own a
desktop context:

- Daemon enforcement runs for desktop sessions on every provider. Today
  `providerSkipsEnforcement` skips providers in `NATIVE_CONTEXT_WINDOW_PROVIDER_IDS`
  because the SDK compacts those itself.
- Desktop sessions set the SDK auto-compact percent to its maximum (100), so the SDK's own
  compaction fires only as a last backstop above the hard fallback.

The two thresholds (70% and 85%) are product decisions for the human, not tuned values.

## `blue_pill(note)`

One operation, `context.self.handoff { note }`, exposed to desktop workers as the MCP tool
`blue_pill` through the same name map as the self-wake tools (`DESKTOP_SELF_WAKE_TOOLS` in
[`worker-profile.ts`](../../packages/daemon/src/lib/desktop/worker-profile.ts) and the
desktop branch of [`mcp-server.ts`](../../packages/daemon/src/lib/operations/mcp-server.ts)).

- Gate: the caller must be a started local HyperNeo worker
  (`work_started_sessions`, `{ adapter: 'hyperneo', id: caller.sessionId }`, kind
  `worker`), as for `schedule.self.*`. There is no target input; it always acts on the
  caller. Notes are 1–4,000 characters.
- Effect: the operation remembers the note on the live session and returns "Saved. End
  your turn now; you will continue in a fresh context." It does not clear inside the tool
  call, because that would cut off the turn waiting for this result.
- At that turn's end, the daemon runs the existing
  [`AgentSession.startFreshContext()`](../../packages/daemon/src/lib/agent/agent-session.ts)
  (today used by Neo's restart), then enqueues one resume message: the session's original
  start message followed by the note under a "Handoff from your earlier context" heading.

The note is saved once, as that resume message in the session's own history; no new table
or column. If the daemon restarts between the tool call and the turn end, the note is lost
and the worker simply continues in its old context; the notice or the hard fallback fires
again. If `startFreshContext` fails, the daemon falls back to the existing compaction so
the worker never stalls.

## Identity stays the same

`startFreshContext` keeps the HyperNeo session id and rotates only the SDK conversation:
it records the old one in `pastSdkSessionIds` and carries the cost baseline forward. So
the `work_started_sessions` row, the todo's worker binding, the worktree, self-wake
schedules, the Neo address and the UI chat stay as they are. The chat shows one session
with the resume message as a visible divider. `work.read` and todo reports keep reading
the same session history.

## Which adapters can do this

| Adapter | Supported | Why |
|---|---|---|
| HyperNeo, local, Claude Agent SDK harness | Yes, first | Desktop workers run here today (`usesDesktopWorkerSettings` requires adapter `hyperneo` and a local place). The daemon sees token usage and owns `startFreshContext`. |
| HyperNeo, local, Codex (OXAP) harness | Yes, when the app-server supports thread clear | `startFreshContext` uses `oxap.clear`; without it the clear is refused and the fallback compaction runs. |
| HyperNeo on another daemon | No | Desktop workers start only on the local daemon. |
| Claude Desktop | No | No desktop workers run there; the daemon sees no live token usage and has no clear or compact verb (`compact` is absent from its adapter). |
| Codex Desktop | No | No desktop workers run there; the adapter can compact an idle thread but has no clear verb. |

## Build plan (after sign-off)

1. `context.self.handoff` operation, the `blue_pill` tool, the prompt line and the
   turn-end fresh-context resume (~120 production lines).
2. The desktop branch of the context-budget decision: notice, hard fallback, enforcement
   for native-window providers and the SDK backstop percent (~80 production lines).

Each slice updates the verify skill with a desktop-worker journey: run a desktop worker
on a test daemon with low thresholds and see the notice, the `blue_pill` call, the fresh
context and the same todo continuing in the same session.
