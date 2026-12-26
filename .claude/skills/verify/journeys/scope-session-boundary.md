# What core asks an extension about a session

Prove, through a real daemon, what core learns about a session's scope from an extension. A
scripted model is used, so no provider is called. Run both modes, each with a fresh absolute
evidence directory:

```bash
for mode in on off; do
  HYPERNEO_SPACE=$mode bash .claude/skills/verify/proof-run.sh "$EVIDENCE-$mode" \
    .claude/skills/verify/scope-session-boundary.ts
done
```

Both `scope-session-boundary.json` files must show `pass: true`.

- Both: after a restart, opening a plain chat replays its queued message, while opening a chat
  that carries a scope keeps the message queued.
- On: search returns the Space and task number for a task chat, before and after a rename; a
  folder outside the Space is refused; a Space agent's own session cannot be archived; and the
  first-turn log names the role and `scopeId`.
- Off: search over a plain chat returns no Space or task number.
