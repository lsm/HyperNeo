# HyperNeo work targets resolve model names and effort

```bash
RUN=$(mktemp -d /private/tmp/hn-model-target-XXXXXX)
mkdir -p "$RUN/home"
env -i HOME="$RUN/home" PATH="$PATH" NODE_ENV=test \
  HYPERNEO_DATA_DIR="$RUN/data" LOG_LEVEL=warn \
  bun .claude/skills/verify/hyperneo-model-target.ts "$RUN"
```

The helper owns an isolated daemon, synthetic custom endpoints, temporary HOME
and database, GitHub stub and ephemeral non-8399 listeners. It invokes the same
WebSocket operations used by the app. Model discovery must expose id/name/provider.
Each work start supplies a provider, model and effort. Within that provider, a
unique case-insensitive display name resolves, a duplicate name refuses with
both IDs without creating a session, and an exact ID wins over a display name.
A shared ID retains the explicitly requested provider.
HyperNeo effort must appear in the work receipt and session thinking readback
before the queued input is processed. The session keeps the accepted spelling,
and the receipt reports the canonical effort even with a legacy spelling,
different casing and repeated whitespace. Evidence is `evidence/observed.json`.
All resources close in finally. This metadata/admission proof does not assert
model inference or provider-specific reasoning output; the endpoint is synthetic.
