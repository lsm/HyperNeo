# Space sessions hold their workspace

Prove that with Space on an active session keeps its Space workspace from being removed,
and that archiving it frees the workspace. The session row is synthetic; no model runs.

```bash
HYPERNEO_SPACE=on bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/space-session-references.ts
```

`space-session-references.json` must show `pass: true` and the refusal naming one active
session. For the Space-off side run [Space-off boot](space-off-boot.md).
