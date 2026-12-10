# Max thinking reaches a llama.cpp-compatible custom endpoint

From the repository root, run the isolated proof with pinned Bun and a fresh
evidence directory.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory .claude/skills/verify/custom-endpoint-llama-max.ts
```

The helper starts the real custom provider for an Anthropic Messages endpoint
with "llama.cpp compatibility for Thinking Off" on, and runs one real SDK
`query()` turn per level against a loopback upstream that records the body.

- Max sends enabled thinking with a budget just under the request's
  `max_tokens`, and no `enable_thinking: false` template switch.
- Off sends disabled thinking with `enable_thinking: false`.

Check the wrapper exit code and `result.json`.
