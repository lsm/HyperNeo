# What Space registers, on and off

Prove that settings, tool text, places, session ownership, caller roles and job retention
that only Space needs exist only with Space on. No model turn or provider key is needed.
Run both modes, each with a fresh absolute evidence directory:

```bash
for mode in on off; do
  HYPERNEO_SPACE=$mode bash .claude/skills/verify/proof-run.sh "$EVIDENCE-$mode" \
    .claude/skills/verify/space-registrations.ts
done
```

Both `space-registrations.json` files must show `pass: true`.

- Both: the `space` adapter's traits are known, so work on an attached daemon that runs Space
  is sent and answered the same way whether or not this one runs it.
- Both: `session.create` with a `spaceId` is refused in neutral words.
- On: the four `spaceEvents` settings and `flags.workflowConnectors` are known, the `work.*`
  tool text and that of `message.send`, `session.parent.set` and `daemon.session.inspect` names
  Spaces, `space` is a known event source, its coordination skill is stored as needing a scope,
  `work.find` lists each Space with a `space:<id>` location and
  narrows to it, `work.start` creates a task there, an agent session reads its own settings
  through its MCP door as `space-agent`, and cleanup drops a two-hour-old reminder job.
- Off: those settings are reported as unsupported, none of that tool text names Spaces, `github` is
  the only event source, no skill needs a scope, the
  `space` adapter is unknown, and the same job is kept for the ordinary week.
