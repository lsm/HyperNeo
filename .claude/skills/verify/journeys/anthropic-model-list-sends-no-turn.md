# Listing Anthropic models sends no model turn

Refreshing the Anthropic model list asks the Claude CLI a control question. It
must never start a turn, which would send `/v1/messages` with the daemon's
credentials.

On an idle machine an unwanted turn rarely beats the CLI shutdown, so the
deterministic check holds the CLI open for a few seconds after it answers:

```bash
cd packages/daemon && node_modules/.bin/vitest run --config vitest.online.config.ts tests/online/lifecycle/model-list-sends-no-turn
```

Then check a real daemon still lists models. Build the web bundle first
(`launch.sh` waits for `/`), then from the repo root:

```bash
export VERIFY_MOCK=model-list-mock.ts
RUN=$(mktemp -d "${TMPDIR:-/tmp}/hyperneo-verify.XXXXXX")
trap '.claude/skills/verify/stop.sh "$RUN" && rm -rf "$RUN"' EXIT
.claude/skills/verify/launch.sh 9311 "$RUN"
export HYPERNEO_DATA_DIR="$RUN/data"
rpc() { VERIFY_PORT=9311 bun .claude/skills/verify/rpc.ts "$@"; }
rpc rpc:providers.create '{"params":{"providerId":"anthropic","displayName":"Anthropic (mock)","kind":"built_in","authType":"api_key","isEnabled":true,"isDefault":true,"sortOrder":0},"credentials":{"apiKey":"sk-devproxy-test-key"}}'
rpc rpc:providers.list '{}'
rpc rpc:providers.listRemoteModels '{"id":"<anthropic id>","options":{"force":true}}'
grep -c 'POST /v1/messages' "$RUN/mock-api.log"
```

Expect a non-empty model list and a count of `0`.
