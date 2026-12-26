# Each model source reaches its upstream

The helper starts an isolated daemon and a local upstream that stands in for every model service. It adds Z.ai, DeepSeek, MiniMax, Kimi, OpenRouter, OpenCode Go, Ollama and one custom endpoint, then sends one chat message through each with a real SDK turn.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/provider-sdk-env.ts
```

Every session must show the upstream reply. `provider-sdk-env.json` records the route, model and credential headers of each request; compare it across a change that touches the SDK env. Keys are synthetic and real accounts are outside this journey.
