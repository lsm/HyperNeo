# Tool override scope, Space on and off

Prove session choices use the canonical operation, legacy scope validation rejects
Space, and Space overrides go through `space.mcp.*`. No provider or GUI is needed. Run each mode with a fresh absolute
evidence directory:

```bash
for mode in on off; do
  HYPERNEO_SPACE=$mode bash .claude/skills/verify/proof-run.sh "$EVIDENCE-$mode" \
    .claude/skills/verify/tool-override-scope.ts
done
```

Both `tool-override-scope.json` files must show `pass: true`,
`sessionChoice` and `spaceScopeRefused`.

- On: `space.mcp` set and clear reach a session in that Space, and a missing Space
  is named (`spaceRequests`).
- Off: `space.mcp` requests have no handler (`spaceRequestsAbsent`).
