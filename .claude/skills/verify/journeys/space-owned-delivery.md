# Space-owned delivery, on and off

Prove what reaches the model and the database through the code Space owns: external
event messages, the turn-end digest, task messages and the Space MCP default. The
model is scripted, the webhooks are signed with a synthetic secret, and all data is
synthetic. Run each mode with a fresh absolute evidence directory:

```bash
for mode in on off; do
  HYPERNEO_SPACE=$mode bash .claude/skills/verify/proof-run.sh "$EVIDENCE-$mode" \
    .claude/skills/verify/space-owned-delivery.ts
done
```

Both `space-owned-delivery.json` files must show `pass: true`.

- On: a Space MCP override is saved and cleared. A workflow worker hears a failed CI
  check as its own message, then two queued PR comments as one digest. All three
  deliveries are `delivered` with their task, run and node. A task message reaches the
  worker.
- Off: a plain session takes a message, and `space.mcp.setEnabled` has no handler.

The journey pauses and resumes the Space before posting webhooks: a freshly started
run registers its declared event topics only on resume, recovery or daemon restart.
