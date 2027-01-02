# Verify Neo coordination through OXAP Codex

Use the isolated daemon and pinned Bun from [Verify HyperNeo](../SKILL.md).
Extend the [released attachment proof](oxap-operation-transport.md) with the
released OXAP archive, pinned native Codex, and its loopback Responses
fixture. Use disposable sessions, a fresh database, and no provider keys.

1. Use the coordinator's model controls to choose Codex and start a fresh
   context. Send a coordination request in Neo. Check that a canary from
   the configured Neo prompt arrives as developer instructions, and that
   the model can use a Neo resident operation to read a disposable todo.
2. Check the model-visible tool list and attempted invocations. A
   disallowed MCP tool, shell or file tool, and a source from an ambient
   test configuration must be unavailable. A denied Neo operation must
   still be refused by the existing handler.
3. Change a standing rule and restart the isolated daemon and hub. Send
   again. Check the new instruction, the same native thread ID, a fresh
   operations grant, and the same restriction. Check a live reattach too.
4. Try the same entry point with a missing capability and an unavailable
   operations source. Check the visible refusal and zero submitted model
   turns. Confirm that scoped sessions, workers, and guarded sessions are
   still refused and an ordinary Codex chat still completes.

Record the wrapper exit code, completed and refused turn counts, and the
observed tool count. Keep prompt text, grant credentials, and test machine
details out of published evidence.
