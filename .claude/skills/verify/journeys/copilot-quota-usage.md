# GitHub Copilot monthly quota

The helper starts the installed Copilot SDK runtime without a login and checks that it knows `account.getQuota`. It then starts an isolated daemon, gives the registered Copilot provider a scripted SDK client, and reads `settings.provider.usage` over the authenticated local WebSocket. Limited premium requests must appear; unlimited chat and code completions must not.

```bash
bash .claude/skills/verify/resource-check.sh && \
  bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/copilot-quota-usage.ts verify
```

Inspect `copilot-quota-usage.json`, `cleanup.json`, `proof.log` and `run-status.json`. No GitHub token is used, so a live quota reply is outside this journey.
