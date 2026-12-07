# Neo's model and thinking match in /neo and the legacy session view

Follow shared isolation setup in SKILL.md. Build the web first
(`bun run --cwd packages/web build`), then run the shared Neo model launcher
with this journey's script, a fresh run directory and two free ports, never 8399:

```bash
NODE_PATH=<playwright node_modules> VERIFY_BROWSER=<chrome binary> \
  VERIFY_NEO_MODEL_SCRIPT=neo-model-sync.mjs \
  bash .claude/skills/verify/neo-model-menu.sh /private/tmp/hn-neo-model-sync-UNIQUE 9395 9396
```

The helper pairs a synthetic browser, saves Sonnet with thinking Off as Neo's
model, opens `/neo` and the root Neo session at `/session/<id>` side by side,
and never reloads either page:

- Both pills start at Sonnet, Thinking: Off.
- Picking Haiku and Medium thinking in the legacy view shows Haiku, Thinking:
  Medium in `/neo`, and Neo's saved preference (`neo.snapshot`) names Haiku.
- Picking Sonnet in `/neo` shows Sonnet, Thinking: Medium in the legacy view.

Both views read the session's own config and pending switch, pushed live on the
session state channel. Evidence: `$RUN/evidence/neo-model-sync.json` and
`<step>-{neo,legacy}.png` for `start`, `legacy-change` and `neo-change`. On a
build without the fix the `legacy-change` step fails with `/neo` still showing
Sonnet, Thinking: Off. A switch made while Neo is replying (the "switches next
turn" state) is driven by `neo-model-thinking-while-busy.md`.
