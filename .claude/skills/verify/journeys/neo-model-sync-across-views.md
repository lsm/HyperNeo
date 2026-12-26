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
- Picking Sonnet in `/neo` shows Sonnet, Thinking: Off in the legacy view.

The helper also checks [the saved choice during a fallback](neo-saved-model.md).
For a switch during a reply, follow [the busy journey](neo-model-thinking-while-busy.md).
