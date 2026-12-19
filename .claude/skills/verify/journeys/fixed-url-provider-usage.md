# Provider usage from fixed URLs

For providers whose usage URL cannot be pointed at a loopback server. The helper starts an isolated daemon in its own process and answers the documented usage URLs inside that process; every other non-loopback request gets a 404, so nothing reaches a provider. It adds each provider with a synthetic key through `providers.create` and reads `settings.provider.usage` over the authenticated local WebSocket.

For each provider it checks the exact URLs, the Authorization form, the normalized result, `not_supported` when the key is refused with 403, and an error without the key on 401. To cover another provider, add an entry to `cases`.

```bash
bash .claude/skills/verify/resource-check.sh && \
  bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/fixed-url-provider-usage.ts verify
```

Inspect `fixed-url-provider-usage.json`, `cleanup.json`, `proof.log` and `run-status.json`. A passing run prints `passed: true` and the providers covered. Live provider responses and UI rendering are outside this journey.
