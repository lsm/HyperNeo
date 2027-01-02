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
  `thread/start`. Keep `run.instructions` unavailable. In the pinned Codex
  release, `thread/resume` preserves the existing context baseline and
  sends context changes. Ordinary developer instructions enter the baseline
  when Codex builds the initial context. The loopback fixture observed the
  original instructions on explicit reopen and idle reattach even when
  resume supplied updated text.
- Accept the instruction field only for a fresh open, which returns a new
  native thread. Refuse the field on explicit reopen before any turn. Reopen
  and internal reattach use `thread/resume` with the thread's accepted
  context. Keep instruction text out of public descriptors and diagnostics.
- Reuse `session.open.tool_sources` and the daemon-issued operations grant.
  Require the single bound operations source to initialize before accepting
  a turn. Preserve source identity and approval policy on reattach and
  require a fresh grant on explicit reopen.
- Codex automatically approves calls to the bound operations service,
  including writes. The released OXAP adapter maps the trusted grant's
  `tool_approval: "approve"` to
  `mcp_servers.<source>.default_tools_approval_mode = "approve"` for that
  service. Keep the global approval policy `never`. Session input and
  ambient configuration cannot grant this approval. The daemon's existing
  operation authorization and human approval gates still apply. See the
  [OXAP mapping](https://github.com/lsm/oxap/blob/v0.2.2/zig/src/adapter/codex/adapter.zig#L844-L859)
  and [Codex approval rules](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/mcp_tool_call.rs#L3203-L3214).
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
  sandbox to deny writes through `apply_patch` and deny escalation. Keep
  shell, images, web search, apps, plugins, multi-agent tools, and Code
  Mode disabled.
- Pin both Codex and the model catalog. Check the exact pin, admitted model,
  and effective native settings at open, including reopen and reattach.
  Refuse an unsupported model or a policy, pin, or required source mismatch
  before submitting a turn. App-server cannot report the full model-facing
  registry. Check the actual requests and tool results through the
  [loopback release fixture](../../.claude/skills/verify/journeys/oxap-codex-restricted-tools.md)
  before each release and when either pin changes.

Do this on the shipped stdio route first. The Go adapter should advertise
only what it implements. The HyperNeo step requires a released native
proof that developer instructions reach the model on both initial and
replacement starts, that unchanged instructions survive resume and reattach,
and that the allowed MCP tools work in each case for every admitted model.

The loopback fixture used OXAP 0.2.2, Codex 0.180.0, and the
[matching model catalog](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/models-manager/models.json).
Start, resume, and reattach showed the same behavior for each model.

| Model | First Responses request | Attached MCP call |
| --- | --- | --- |
| `gpt-5.5` | All five allowed built-ins. `tool_search` discovers the attached tool. | An unannotated `invoke` write reached the bound source and returned its result in every phase. The native policy refused the same call without the trusted approval grant. |
| `gpt-6.2-sol` | No `tools` field with Code Mode disabled, even with the approved grant. | Tool discovery by the model is unverified. |

The `gpt-5.5` control fixture exposed a second MCP service with the same
tool and no approval grant. Codex refused its calls before dispatch and
the read-only sandbox blocked `apply_patch` writes in every phase.

Admit only `gpt-5.5` for this pin after the coordinator verification passes.
Refuse every other model before opening the thread. A model whose request
has no `tools` field requires evidence that the real model can discover
the tool name itself under this profile. A scripted call supplying the
name is insufficient.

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
- Use the same OXAP open plan for the strict tool policy and operations grant.
  Include the rendered prompt on a fresh open. Require both capabilities and
  a usable operations grant before the first turn and on reopen. Before
  submitting a turn, compare a fingerprint of the exact rendered developer
  instruction bytes with the fingerprint saved with the active Codex thread.
  Save the fingerprint with the thread binding so the comparison survives
  daemon restart. A missing fingerprint cannot establish a match.
- At the next idle turn boundary after a change, open a fresh restricted
  Codex thread with the current prompt and a fresh operations grant. Let any
  in-flight turn finish on its current thread. Once the replacement is ready,
  save the new thread and fingerprint together, then submit the waiting turn
  once. An unchanged prompt keeps the same thread across turns and restarts.
  The Neo binding and saved HyperNeo transcript stay visible in the same chat.
  The replacement starts with the current prompt and the next turn's input.
  No prior messages, summaries, or tool results are replayed into it.
- Missing capabilities, an unavailable required source, or a failed restricted
  open or reopen produce a visible refusal before a turn is submitted. If a
  required replacement fails, the old binding stays recorded and the waiting
  turn is refused. The ordinary legacy-resume path does not apply to Neo.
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
