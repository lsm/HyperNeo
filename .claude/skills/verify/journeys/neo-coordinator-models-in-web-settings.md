## Neo coordinator models in web Settings

Build the web UI with `bun run --cwd packages/web build`, then run:

```bash
NODE_PATH=<directory-containing-playwright> \
  bash .claude/skills/verify/neo-model-settings.sh "$RUN" 9381 9382
```

Use a fresh absolute synthetic run directory. Both ports must be free and neither
may be 8399; the helper uses a separate local model fixture without port 8000.
It starts from `env -i`, synthetic HOME/data/DB, NODE_ENV=test and a GitHub stub.
The only synthetic provider credential is created through RPC in that test DB.
Set `VERIFY_BROWSER` to an installed Chromium executable when Playwright's own
headless browser is unavailable. The browser always runs headlessly.

The actual built Settings > Neo page shows the primary and ordered fallbacks
with model, thinking and compaction controls. The helper chooses a model,
cancels a primary switch, then confirms it and checks that the Neo compaction
default survives. It adds fallbacks via "Add Neo model", changes thinking and
reorders them. The helper sets the primary's auto-compact to 70% and checks
both fallbacks inherit it after desktop and mobile reloads. It then saves an
explicit 42% fallback and checks that value through `neo.snapshot` and after
reload. Clearing the saved chain persists an explicit empty array and removes
the fallback controls. Evidence is in `evidence/neo-model-settings.json` and the
desktop and mobile PNGs.
Browser and helper-owned daemon/mock close on success or failure.

Focused Settings contracts also cover cross-provider catalog entries, server
thinking options, unavailable providers, human-operation refusal rolling edits back
and primary-only edits preserving inherited fallback behavior. This web journey
uses synthetic Anthropic models; the former Neo-only execution journey was retired in #8114; see
[model runtime removal](neo-coordinator-model-fallback-backend.md). Stored Neo
fallback preferences no longer override the ordinary session recovery policy. No real account quota or GUI session
is used. The Settings PR contains no new fallback execution policy.

It also checks 90 resets to an omitted override, the Neo popover lists models
instead of linking here, and ordinary Settings > Models contains no Neo preference controls.

The auto-compaction percentage control in #8121 keeps its existing preference
and snapshot API. Its value writes the ordinary per-session setting; verify
its daemon behavior with [per-session compaction](neo-auto-compact-percentage.md).
