# OXAP Codex for the Neo coordinator

Ordinary OXAP Codex chats already start and resume a native thread with a
session-bound HyperNeo operations MCP source. Neo also needs its developer
instructions and an enforceable tool boundary. The HyperNeo admission gate
refuses instructions, tool restrictions, worker operations, scoped sessions,
and Neo itself. The Go adapter's `OpenWithSources` supports MCP attachments,
but its instruction capability is unavailable. HyperNeo's released stdio
hub ships the Zig adapter, and [ordinary chat wiring already uses it](oxap-codex-tools.md).
See [admission](https://github.com/lsm/HyperNeo/pull/10136),
[operations wiring](https://github.com/lsm/HyperNeo/pull/11849), and the
[OXAP release build](https://github.com/lsm/oxap/blob/v0.2.2/.github/workflows/release-binaries.yml).

## 1. Release the OXAP support

- Add a session-open instruction field and capability. Send the single
  developer instruction string through `developerInstructions` on
  `thread/start` and `thread/resume`, including adapter reattachments.
  Keep `run.instructions` unavailable. An explicit reopen supplies the
  current instructions. An internal reattach carries forward those already
  accepted for the thread. Keep instruction text out of public descriptors
  and diagnostics. See the [pinned Codex resume schema](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/app-server-protocol/schema/json/v2/ThreadResumeParams.json).
- Reuse `session.open.tool_sources` and the trusted credential reference.
  For the restricted open, require the declared MCP sources to initialize
  before accepting a turn. Preserve source identity on reopen and require
  fresh credentials when the caller reopens.
- Add one session-open tool restriction for **only the attached MCP
  sources**, with an optional allowlist of their tools. Use Codex's native
  settings to suppress built-ins and ambient sources from user or project
  configuration. Filter MCP tools before the first turn and preserve the
  restriction on resume and subsequent turns. A restricted turn cannot
  widen this ceiling through per-run tool selection. The existing degraded
  `run.tool_selection` filters MCP tools and leaves built-ins available, so
  it cannot satisfy this request. Keep native approval and deny any request
  for escalation. Advertise the restriction only for the adapter path and
  native version that enforce it. Refuse the open if the policy or a
  required source cannot be enforced.

Do this on the shipped stdio route first. The Go adapter should advertise
only what it implements. Require a released native start and resume proof
that the developer text reaches the model and only the permitted source
tools are visible and callable. If Codex cannot enforce the restricted
catalog on both paths, the HyperNeo step stays blocked.

Estimate: 6 files, 180 production lines, 150 test lines. The slice covers
the open contract, hub wiring, adapter capability and native encoding.
Ordinary opens retain their existing behavior.

## 2. Wire the Neo coordinator in HyperNeo

- Honor an explicit OXAP Codex choice for the bound coordinator at its
  existing fresh-context boundary. Keep the Neo binding and saved
  transcript. An existing Claude thread cannot resume as a Codex thread.
  Ordinary opens, the front conversation, helpers, and workers keep their
  current admission and routing.
- Use the existing Neo configuration builder for its prompt, including
  pack guidance and standing rules. For this mode, configure the
  coordinator's operations MCP catalog as its entire tool surface. This
  first slice covers coordination through Neo operations. Claude-specific
  tools such as Bash, direct file reads, and general connector tools are
  outside it. Use the current operation handler's caller identity and
  authorization checks, including approval and todo gates.
- Pass the prompt, strict tool policy, and existing operations grant through
  the same OXAP open plan. Require both capabilities and a usable operations
  grant before the first turn and on reopen. A prompt change takes effect by
  reopening the same Codex thread with the updated instruction at the next
  idle turn boundary. Missing capabilities, a legacy binding without the
  source, or a failed restricted reopen produce a visible refusal. The
  ordinary legacy-resume path does not apply to Neo.
- Admit only this daemon-derived profile for the bound Neo coordinator.
  Keep refusing Space or other scoped sessions, worker operations, runtime
  and configured tool guards, named agents, custom tool lists and MCP
  sources, incompatible permission or sandbox settings, additional
  directories, and unsupported turn, budget, and thinking limits. Admission
  uses the stored binding and effective settings before opening the thread.
  The OXAP adapter enforces the tool surface. Daemon operation handlers
  still decide which actions the caller may take.

Estimate: 8 files, 190 production lines, 180 test lines. The slice covers
coordinator configuration and activation, admission, the existing open
plan, and the OXAP pin. It needs no second runner or fallback.

Use the [coordinator verification journey](../../.claude/skills/verify/journeys/neo-oxap-codex.md)
before enabling the HyperNeo path.
