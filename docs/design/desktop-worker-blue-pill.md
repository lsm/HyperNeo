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

The model cannot see its own token count. The daemon can: every fifth streamed event
(`CONTEXT_REFRESH_EVENT_INTERVAL`) and every turn end already update `ContextInfo` and run
[`enforceContextBudget`](../../packages/daemon/src/lib/agent/context-budget-enforcement.ts)
(called from
[`sdk-message-handler.ts`](../../packages/daemon/src/lib/agent/sdk-message-handler.ts),
reasons `event-tick` and `turn-end`). That pipeline today enqueues a compaction at the
threshold. For a session with `toolProfile: 'desktop'` it does two different things:

| Used share of the window | Action |
|---|---|
| ≥ 70% (notice), once per context | Enqueue a short notice through the session's message queue, the same path that delivers a human message mid-turn: "Context is 70% full (140k of 200k). Finish the step you are on, then call `blue_pill` with your handoff note: the task, where you got to, the next step. Don't start a long action first." |
| ≥ 85% (hard fallback) and no `blue_pill` yet | The daemon takes the pill itself: interrupt the turn at the next tool result, never in the middle of a tool call, use the worker's last visible assistant text (up to 2,000 characters) as the note, prefixed "The worker did not write a handoff note; its last message was:". |

The model decides *when* inside that window: it finishes the current click or step and
writes the note while it still has the context to write a good one. It may also call
`blue_pill` earlier on its own; the desktop worker prompt gets one line saying the tool
exists and what the note should hold. The hard fallback never calls a model, so it stays
fast; it is only a floor, not the normal path.

The decision stays one pure function: `decideContextBudgetCompaction` gains a desktop
branch over `{ totalUsed, window, noticed }` returning `notice`, `pill` or `none`. The branch lives inside
`enforceContextBudget`, which receives the session's tool profile, so every caller (stream
event, turn end and the model-switch re-evaluation) gets the same desktop decision. It is
evaluated right after `gateNoWindow`, before `gatePercentDisabled`, the cooldown and the
compacting gates, so the 100% SDK percent below does not stop it. It does not use the
compaction cooldown, which is time-based. `noticed` is one flag on the live
session, set when the notice is enqueued and reset by the fresh context, so each context
gets exactly one notice and the 85% check runs whether or not it was sent.

Usage is sampled, not exact, so one large screenshot can jump past both lines before the
notice is read. That is fine: the next sample at or above 85% takes the pill. If the
provider rejects the request as too long first (`prompt_too_long`, which today trips the
circuit breaker), a desktop session takes the same daemon pill instead of stopping. If a fresh context
hits `prompt_too_long` or the 85% line before its first reply, the resume itself is too
big: no second pill runs, and the worker stops with a `failed` report to Neo.

Everything below applies to desktop sessions on the Claude Agent SDK harness (see the
adapter table). Two adjustments make the daemon, not the SDK, own their context:

- Daemon enforcement runs for them on every provider. Today
  `providerSkipsEnforcement` skips providers in `NATIVE_CONTEXT_WINDOW_PROVIDER_IDS`
  because the SDK compacts those itself.
- Desktop sessions pass the SDK auto-compact percent at its maximum (100) and no
  `CLAUDE_CODE_AUTO_COMPACT_WINDOW`; this wins over session, model and window overrides in
  `query-options-builder.ts` and in the final child environment `query-runner.ts` builds,
  so the SDK's own compaction is only a last backstop. `/compact` entries still queued for
  a desktop session are dropped with `removePendingInternalCompactions()` when it starts.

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
- Effect: the operation saves the note as `pendingHandoff` in the session's existing
  `metadata` JSON and returns "Saved; continuing in a fresh context." It does not clear
  inside the tool call, because the turn is waiting for this result. From the moment the note
  is saved, the session's `canUseTool` refuses every further tool call with "handoff in
  progress", so no desktop action runs after it. Calls already running finish; then the
  daemon interrupts the turn, so the model cannot keep going in the old
  context. The daemon pill saves its own note and interrupts the same way. While a handoff
  is pending, a second `blue_pill` returns `exists`, the hard fallback does nothing, and
  mailbox delivery to the session waits, so no message lands in the old context or ahead
  of the resume.
- Once the turn has stopped, the daemon runs the existing
  [`AgentSession.startFreshContext()`](../../packages/daemon/src/lib/agent/agent-session.ts)
  (today used by Neo's restart) and sends one resume message through the session mailbox,
  the durable path human and Neo messages already use. The resume holds the worker's current
  todo brief, the note under a "Handoff from your earlier
  context" heading, and one fixed line: "Take a screenshot first and check whether your
  last action finished before you act again." The hold lets this one message (mailbox key `id`) through. Then `pendingHandoff` is
  removed and held deliveries continue.

The current todo is the one `todoWorkerReportTarget(db, sessionId)` returns, the lookup the
`report` tool already uses (`agent-session.ts`). Its id is saved in `pendingHandoff` at
pill time, so a restart rebuilds the same brief. Its brief is rebuilt by the
same code dispatch runs in `todo-runner.ts` (for a desktop worker, the computer-use pack's
`workerTemplateBrief` and template context), not read back from history, because a reused
worker's earlier messages can belong to another todo. If no current todo is found, the
handoff stops: the worker reports `failed` to Neo with the note, and nothing is resumed.

`pendingHandoff` is `{ id, note, todoId, phase }`, with `phase` `saved` or `cleared`, so the note is never only in memory
and no table or column is added. Each step checks recorded facts first, so a restart
mid-way finishes the remaining steps without repeating done ones:

- Clear only in phase `saved`.
  `startFreshContext()` is changed to write the retired-context metadata, the cleared
  id and `phase: 'cleared'` in one session update (today they are two), so a crash leaves either the old state
  or the cleared one, never half. It writes only after the query has confirmed it
  stopped; if neither the reset nor the stop succeeds, it throws and nothing is cleared.
- In phase `cleared`, send the resume with `id` as its mailbox idempotency key, then
  remove `pendingHandoff`. A restart in this phase sends again; the key makes it once.

If the clear fails, `pendingHandoff` stays, no resume is sent into the old context, and
the session shows the error through the existing query-failure path. The next daemon load
retries. No compaction runs on this path.

The other place a desktop worker is compacted today is `compactBeforeReuse`, before an
idle worker takes a new todo. For a desktop session on the Claude Agent SDK harness, that
path runs `startFreshContext()` instead, with no note, because a new todo is a new job.
The adapter's `compact` verb itself is unchanged.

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
| HyperNeo, local, Codex (OXAP) harness | Not in this design | The agent reports its own window (`agentReportsWindow` skips daemon enforcement) and compacts itself; a clear depends on the app-server's `clear`. These sessions keep today's behavior and get no `blue_pill` tool. A later change can add them. |
| HyperNeo on another daemon | No | Desktop workers start only on the local daemon. |
| Claude Desktop | No | No desktop workers run there; the daemon sees no live token usage and has no clear or compact verb (`compact` is absent from its adapter). |
| Codex Desktop | No | No desktop workers run there; the adapter can compact an idle thread but has no clear verb. |

## Build plan (after sign-off)

One PR (~220 production lines), so the tool, the trigger and the suppressed compaction
ship together and never act on one context side by side: the `context.self.handoff`
operation and `blue_pill` tool, the prompt line, the desktop branch of the budget
decision, the turn-end clear and resume, the reuse swap and the SDK backstop percent.

The PR updates the verify skill with a desktop-worker journey: run a desktop worker
on a test daemon with low thresholds and see the notice, the `blue_pill` call, the fresh
context and the same todo continuing in the same session.
