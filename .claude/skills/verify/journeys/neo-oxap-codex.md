# Verify Neo coordination through OXAP Codex

Use the isolated daemon and pinned Bun from [Verify HyperNeo](../SKILL.md).
Run the coordinator journey and the
[restricted tools fixture](oxap-codex-restricted-tools.md) with the released
OXAP hub containing the new open contract, Codex 0.180.0, and its pinned
model catalog. Use disposable sessions, a fresh database, and no provider keys.

The [released attachment proof](oxap-operation-transport.md) is a separate
transport regression for Codex 0.171.0 on a daemon revision pinned to
OXAP 0.2.1.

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
3. Seed a transcript canary in a user message. With the prompt unchanged,
   send again after parking and again after restarting the isolated daemon
   and hub. Check the same thread ID and original instruction in the model
   requests. Check the fresh operations grant on explicit reopen.
4. Hold a turn open in the loopback fixture, change a standing rule, and
   queue a turn. Check that the held turn completes on its original thread.
   Check that the queued turn is submitted once on a new thread with the
   new instruction, a fresh grant, and the same tool policy. The existing
   Neo chat still shows the earlier transcript. Inspect the new thread's
   first model request for the new instruction and queued input, and check
   that neither the old instruction nor the transcript canary appears.
   Restart with the new prompt unchanged and check that it resumes the
   replacement thread. Repeat the prompt change while the daemon is stopped
   and verify a fresh thread on the first turn after restart.
5. Make the required fresh open fail after a prompt change. Check the
   visible refusal, the saved transcript, and zero submitted model turns.
   Restore the open path and verify that the next turn uses the new prompt
   on a fresh thread.
6. Try the same entry point with an unsupported model, a pin or setting
   mismatch, a missing capability, and an unavailable operations source.
   Check the visible refusal and zero submitted model turns. Confirm that
   scoped sessions, workers, and guarded sessions are still refused and an
   ordinary Codex chat still completes.

Record the wrapper exit code, completed and refused turn counts, and MCP
call and result counts. Keep prompt text, grant credentials, and test
machine details out of published evidence.
