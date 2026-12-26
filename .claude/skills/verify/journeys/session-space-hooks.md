# Session hooks, on and off

Prove what deleting and archiving a session ask an extension, through a real daemon.
No model turn or provider key is needed. Run both modes, each with a fresh absolute
evidence directory:

```bash
for mode in on off; do
  HYPERNEO_SPACE=$mode bash .claude/skills/verify/proof-run.sh "$EVIDENCE-$mode" \
    .claude/skills/verify/session-space-hooks.ts
done
```

Both `session-hooks.json` files must show `pass: true`.

- Both: `session.clone.spawn` and `session.clone.return` do not exist. A session that
  names a Space that is gone still archives.
- On: deleting or archiving a chat nested under a Space agent, the shape the removed
  copy feature left behind, removes it from the Space and sends
  `space.updated`. `daemon.extensions` lists `space` once.
- Off: `daemon.extensions` does not list `space`.

Chats nested before the copy feature was removed keep their parent link: they stay
nested in the sidebar, with no "Return to parent" button.
