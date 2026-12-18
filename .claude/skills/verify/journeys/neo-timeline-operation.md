# Verify the staged Neo timeline operation

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/publication-open-target.ts
```

The isolated daemon rejects `neo.conversation.timeline.read` through its
unmodified WebSocket registry. The proof then adds the operation to the
disposable registry and reads the same publications through the WebSocket.
Check that the wire response includes current and revision Open links and
that the stored rows stay unchanged. Require exit 0, `timelineUnregistered`,
`revisionOpenTarget`, and `resourcesClosed`.

The Wire slice must register the operation and run the 20 ms Linux gate
through the normal daemon registry before clients switch.
