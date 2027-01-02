# Verify Neo coordination through OXAP Codex

Use the isolated daemon and pinned Bun from [Verify HyperNeo](../SKILL.md).
Use the [released attachment proof](oxap-operation-transport.md) with the
released OXAP archive, pinned native Codex and model catalog, and the
[restricted tools fixture](oxap-codex-restricted-tools.md). Use disposable
sessions, a fresh database, and no provider keys.

1. Use the coordinator's model controls to choose Codex and start a fresh
   context. Send a coordination request in Neo. Check that a canary from
   the configured Neo prompt arrives as developer instructions, and that
   the model can use Neo operations to read and update a disposable todo.
2. Exercise tool discovery and calls against the verified release profile.
   Check that `tool_search` cannot discover an excluded MCP tool or an
   ambient source. Check that Codex refuses escalation and file writes via
   `apply_patch`. Check that the bound service's write reaches its handler
   without a native approval prompt. A write that requires human approval
   must still stop at the daemon's existing gate.
3. Change a standing rule and restart the isolated daemon and hub. Send
   again. Check the new instruction, the same native thread ID, a fresh
   operations grant, and the same restriction. Check a live reattach too.
4. Try the same entry point with an unsupported model, a pin or setting
   mismatch, a missing capability, and an unavailable operations source.
   Check the visible refusal and zero submitted model turns. Confirm that
   scoped sessions, workers, and guarded sessions are still refused and an
   ordinary Codex chat still completes.

Record the wrapper exit code, completed and refused turn counts, and MCP
call and result counts. Keep prompt text, grant credentials, and test
machine details out of published evidence.
