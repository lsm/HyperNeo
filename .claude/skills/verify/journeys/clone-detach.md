# Nested chats when their parent goes, Space on and off

Prove what happens to a chat nested under a deleted or archived one, through a real daemon.
No model turn or provider key is needed. Run both modes, each with a fresh absolute
evidence directory:

```bash
for mode in on off; do
  HYPERNEO_SPACE=$mode bash .claude/skills/verify/proof-run.sh "$EVIDENCE-$mode" \
    .claude/skills/verify/clone-detach.ts
done
```

Both `clone-detach.json` files must show `pass: true`.

- Both: deleting or archiving a parent asks what to do with its nested chats. `flatten`
  detaches them, `cascade` deletes or archives them with the parent.
- On: a Space agent's own chat cannot be deleted or archived by the session requests.
  Deleting the agent with `flatten` turns each nested chat into an agent with the parent's
  instructions, marks the chat `flattened_clone` and sends `spaceAgentV2.created`.
- Off: the Space agent requests have no handler.
