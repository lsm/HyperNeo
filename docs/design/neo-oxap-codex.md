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
  and diagnostics. See the [pinned Codex resume schema](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/schema/json/v2/ThreadResumeParams.json).
- Reuse `session.open.tool_sources` and the trusted credential reference.
  For the restricted open, require the declared MCP sources to initialize
  before accepting a turn. Preserve source identity on reopen and require
  fresh credentials when the caller reopens.
- Add one session-open tool restriction for declared MCP sources, with an
  optional allowlist of their tools. Exclude ambient sources and filter MCP
  tools before registration so `tool_search` can discover only registered
  tools. Preserve the restriction on resume and reattach. Per-run tool
  selection cannot widen it.
- Allow the declared MCP tools plus `list_mcp_resources`,
  `list_mcp_resource_templates`, `read_mcp_resource`, `apply_patch`, and
  `tool_search`. The restricted MCP source exposes no resources or resource
  templates. Keep the previously accepted `create_goal`, `get_goal`,
  `update_goal`, and `request_user_input` disabled under the pinned settings.
  Automatically refuse any native user-input request. Keep the read-only
  sandbox to deny writes through `apply_patch`, preserve native approval
  policy, and deny escalation. Keep shell, images, web search, apps,
  plugins, multi-agent tools, and Code Mode disabled.
- Pin both Codex and the model catalog. Check the exact pin, admitted model,
  and effective native settings at open, including reopen and reattach.
  Refuse an unsupported model or a policy, pin, or required source mismatch
  before submitting a turn. App-server cannot report the full model-facing
  registry. Check the actual requests and tool results through the
  [loopback release fixture](../../.claude/skills/verify/journeys/oxap-codex-restricted-tools.md)
  before each release and when either pin changes.

Do this on the shipped stdio route first. The Go adapter should advertise
only what it implements. The HyperNeo step requires a released native
proof that developer instructions reach the model and the allowed MCP
tools work on start, resume, and reattach for every admitted model.

The loopback fixture used OXAP 0.2.2, Codex 0.180.0, and the
[matching model catalog](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/models-manager/models.json).
Start, resume, and reattach showed the same behavior for each model.

| Model | First Responses request | Attached MCP call |
| --- | --- | --- |
| `gpt-5.5` | All five allowed built-ins. `tool_search` discovers the attached tool. | The current operations tool shape requires native approval and is refused under `never`. A genuinely read-only fixture tool completes the round trip. |
| `gpt-6.2-sol` | No `tools` field and no tool discovery path with Code Mode disabled. | A scripted call that supplies the name can reach the read-only fixture tool. The current operations tool shape is refused under `never`. |

The Neo admission list is empty for this pin. Admit a model only when the
release fixture can discover and invoke the existing operations catalog
under the approved settings. Refuse all other models before opening the
thread. Any change to the native approval rules requires separate approval.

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
  coordinator's operations MCP catalog within the restricted profile
  above. This first slice covers coordination through Neo operations.
  Claude-specific tools such as Bash, direct file reads, and general
  connector tools are outside it. Use the current operation handler's caller
  identity and authorization checks, including approval and todo gates.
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
  The OXAP adapter enforces the restricted open profile. Daemon operation
  handlers still decide which actions the caller may take.

Estimate: 8 files, 190 production lines, 180 test lines. The slice covers
coordinator configuration and activation, admission, the existing open
plan, and the OXAP pin. It needs no second runner or fallback.

Use the [coordinator verification journey](../../.claude/skills/verify/journeys/neo-oxap-codex.md)
before enabling the HyperNeo path.
