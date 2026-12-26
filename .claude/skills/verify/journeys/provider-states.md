# Provider settings states

Set `BUILD_DIR` to an absolute build output directory. Build the web UI with `bun run --cwd packages/web build --outDir "$BUILD_DIR/web"`, then run:

```bash
VERIFY_BROWSER="$CHROME_EXECUTABLE" \
NODE_PATH="$PLAYWRIGHT_MODULES" \
  bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/provider-states.ts "$BUILD_DIR/web"
```

Use a fresh absolute evidence directory. The helper starts an isolated daemon with
synthetic provider records and mock providers, then drives full settings in a headless
browser. `providers.list` returns `ready` (including inherited credentials and a sign-in
due for refresh), `needs_sign_in`, `refused`, `unreachable` (transient failure, failed
connection check or stopped local server) and `off`. A credential failure is `refused`
for a key and `needs_sign_in` for a sign-in. Exercise OpenRouter discovery with a synthetic
403 response and a persisted OAuth login requirement on an unhealthy provider. Check that an Ollama
Cloud 401 returns `refused` and an offline local Ollama server with a key returns
`unreachable`. Across the three list modes, require zero inherited account queries, then one for
`auth.providers` even when that lookup fails. Full settings keeps today's wording and raw
error text for every state, and no `providers.list` or `auth.providers` reply contains a
key. Evidence: `provider-states.json`, `provider-states-web.json`,
`provider-states-1280.png` and `provider-states-390.png`.
