# HyperNeo work targets resolve model names and effort

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/hyperneo-model-target.ts
```

The helper owns an isolated daemon, synthetic custom endpoints, temporary HOME
and database, GitHub stub and ephemeral non-8399 listeners. It invokes the same
WebSocket operations used by the app. Model discovery must expose id/name/provider.
Each work start supplies a provider, model and effort. Within that provider, a
unique case-insensitive display name resolves, a duplicate name refuses with
both IDs without creating a session, and an exact ID wins over a display name.
A shared ID retains the explicitly requested provider.
HyperNeo effort must appear in the work receipt and session thinking readback
before the queued input is processed. Canonical names with surrounding
whitespace and mixed case appear canonically in both places. A legacy effort
returns `unsupported_effort` before creating a session. Retain `observed.json`.
All resources close in finally. This metadata/admission proof does not assert
model inference or provider-specific reasoning output; the endpoint is synthetic.
