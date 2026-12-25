# Session hooks, on and off

Prove what sessions ask an extension through a real daemon: copying, reporting back,
deleting and archiving. No model turn or provider key is needed. Run both modes, each
with a fresh absolute evidence directory:

```bash
for mode in on off; do
  HYPERNEO_SPACE=$mode bash .claude/skills/verify/proof-run.sh "$EVIDENCE-$mode" \
    .claude/skills/verify/session-space-hooks.ts
done
```

Both `session-hooks.json` files must show `pass: true`.

- Both: an ordinary session is cloned, the clone reports back and is deleted. A session
  that names a Space it is no agent of cannot be cloned, and still archives.
- On: a Space agent's clones join its Space, a paused Space refuses both a clone and a
  report, and deleting or archiving a clone removes it from the Space and sends
  `space.updated`. `daemon.extensions` lists `space` once.
- Off: `daemon.extensions` does not list `space`.
