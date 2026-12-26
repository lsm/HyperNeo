## Bridge request and error replies

```bash
NODE_ENV=test bun .claude/skills/verify/bridge-request-replies.ts
```

Starts the Copilot, Ollama, OpenAI chat and OpenAI responses bridge servers with
synthetic upstreams (no account or provider key) and prints every HTTP reply to
good and bad requests, Ollama stream endings, the Copilot session settings and
its failure replies. Ids and ports are masked, so for a refactor run it on the
base and on the change and `diff` the two outputs: they must be identical.
