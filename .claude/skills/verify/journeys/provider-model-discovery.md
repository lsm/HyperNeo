# Provider model lists

The helper starts an isolated daemon in its own process and answers every provider's model list inside that process. It adds Z.ai, MiniMax, Kimi, DeepSeek and OpenCode Go, then reads each list through `providers.listRemoteModels`.

For each provider it checks the reply without a key, the URL and key of the first request, the cached second read, a forced read, and two reads with a custom base URL (only MiniMax and Kimi request it).

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/provider-model-discovery.ts
```

It also adds Ollama Cloud and checks the empty reply without a key, the cached second read, a forced read and a custom base URL.

Inspect `provider-model-discovery.json`, `cleanup.json`, `proof.log` and `run-status.json`. Real provider accounts are outside this journey.
