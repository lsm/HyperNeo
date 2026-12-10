# MCP SDK starts a stdio server

Run this journey for changes to the daemon's MCP SDK stdio launcher dependency.
Use the repository's pinned Bun from the checkout root.

```bash
if [ "$(uname -s)" = Darwin ]; then
  bash .claude/skills/verify/resource-check.sh
fi && \
bun install --frozen-lockfile && \
bash .claude/skills/verify/with-run.sh bash -c '
  mkdir -p "$RUN/home" "$RUN/tmp"
  env -i PATH="$PATH" HOME="$RUN/home" TMPDIR="$RUN/tmp" NODE_ENV=test \
    bun .claude/skills/verify/mcp-stdio-spawn.mjs
'
```

The proof reports the version resolved from the installed SDK and checks every
locked `cross-spawn` version against GHSA-w3gc-668g-rf8f. It starts a synthetic
subprocess with the SDK's stdio client and checks its initialization and ping
reply. It uses no daemon, provider, or network service. This smoke covers
ordinary stdio launches on the proof host.
