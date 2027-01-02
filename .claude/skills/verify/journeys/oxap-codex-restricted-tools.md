# Verify the restricted Codex release

Before each release, run the released OXAP stdio hub and pinned Codex with
the pinned model catalog in disposable homes. Use the [released reopen
fixture](https://github.com/lsm/oxap/blob/v0.2.2/.claude/skills/verify/scripts/codex-tool-source-reopen.py)
as the starting point. Direct the model and MCP endpoints to loopback and
use no provider keys. Give the fixture the same tool schemas and annotations
as the operations source.

1. For each candidate model, open with a synthetic developer instruction,
   explicitly reopen with a fresh grant and no instruction field, and
   reattach after parking. Check the same thread ID and instruction in all
   three phases. Attempt an explicit reopen with a different instruction
   and check refusal before any model request. Open fresh with the different
   instruction and a fresh grant. Check a new thread ID and that the first
   model request contains the new instruction and omits the original
   instruction and earlier turn input. Park and reattach the replacement
   and check the new instruction is still present. Record directly declared
   tools and deferred tools returned by `tool_search` in each phase. Check
   the allowed surface in the [design](../../../../docs/design/neo-oxap-codex.md).
   Search for an excluded tool and an ambient source and check that neither
   is returned.
2. With global approval `never`, put `tool_approval: "approve"` on the
   trusted grant for the bound operations service. Return a scripted call
   for the discovered, unannotated `invoke` tool to update a disposable
   todo. Require a `tools/call`, the state change, and the result in the
   next Responses request in each phase. As controls, omit the grant's
   approval field, then use an approved grant with a separate, unapproved
   MCP service visible only in the control fixture. Check native approval
   refusals and zero dispatches to unapproved services.
3. Check empty resource and template listings and a refused resource read
   where those tools are exposed. Simulate a native user-input request and
   check refusal. Where `apply_patch` is exposed, attempt to write a disposable
   file and assert that the sandbox denies it and the file is absent.
4. For a candidate whose request lacks `tools`, require evidence that the
   real model discovers the tool name itself under this profile. Keep it
   out of admission until then. A scripted call supplying the name only
   checks dispatch.

Record the binary and catalog digests, exit codes, instruction presence,
thread reuse or replacement, declared and discovered tool names, and call,
result, and refusal counts for each model and phase.
