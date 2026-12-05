# Recover an approved desktop action after restart

Run with the isolated daemon wrapper in SKILL.md. This journey uses no
provider, model ports or native Desktop peer.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/worker-action-outcomes.ts
```

Seed the synthetic database with a claimed approval whose result was never
recorded, a recorded approval, and a spent historical card. Restart the daemon
and read the real Work cards over WebSocket. The interrupted action becomes
unknown. The recorded and historical cards retain their original state.
Keep `observed.json`, `cleanup.json` and `run-status.json`.
