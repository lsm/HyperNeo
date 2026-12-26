# Retry a proposal with child matters

Use the pinned Bun and a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/ask-one-per-matter.ts family-order
```

In `observed.json`, check the reply to "retry with child matters". Neo should
receive the original matter with its own step first, then z, b and a. The first
two children share a timestamp and keep insertion order. The later child a
appears last even though it was inserted first.
