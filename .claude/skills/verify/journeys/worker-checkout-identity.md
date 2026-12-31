# Release worktrees with verified creation identity

Run the isolated daemon proof with the pinned Bun version and a fresh evidence directory.

```bash
PATH="$(dirname "$(command -v bun)"):/usr/bin:/bin:/usr/sbin:/sbin" \
  bash .claude/skills/verify/proof-run.sh "$out" .claude/skills/verify/worker-checkout-identity.ts
```

The proof creates a local bare origin, starts a Copilot worker through RPC with
the protocol fixture, and uses the HyperNeo driver to create a worker without
a provider turn. A synthetic Codex record supplies an old workspace. Archive
and sweep run through the owner WebSocket.

Check that archive removes the two clean, published worktrees. Check that it
keeps the replacement at a reused path, the open file, the unpublished commit,
and the checkout referenced by a human chat. The chat stays open. The legacy
Codex workspace stays in place, and the sweep reports that it is outside the
managed root. Retrying after closing the open file removes its checkout.
Compare `worker-checkout-identity.json` and the wrapper exit status
before and after the change.
