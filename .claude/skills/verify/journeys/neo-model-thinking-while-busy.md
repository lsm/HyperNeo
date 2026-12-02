# A model and thinking picked in /neo while Neo replies both apply next turn

Follow shared isolation setup in SKILL.md. Build the web first
(`bun run --cwd packages/web build`), then run the shared Neo model launcher
with this journey's script and holding mock, a fresh run directory and two free
ports, never 8399 (the mock also uses its port + 1000 internally):

```bash
NODE_PATH=<playwright node_modules> VERIFY_BROWSER=<chrome binary> \
  VERIFY_NEO_MODEL_SCRIPT=neo-model-busy.mjs VERIFY_NEO_MODEL_MOCK=neo-model-busy-mock.ts \
  bash .claude/skills/verify/neo-model-menu.sh /private/tmp/hn-neo-model-busy-UNIQUE 9415 9416
```

The helper saves Sonnet with thinking Off as Neo's model, adds a synthetic
custom endpoint "Busy Target" served by the mock, and sends "Hello Neo" in
`/neo`. The mock holds that reply while `$RUN/hold` exists, so Neo stays busy.
Anthropic to a custom endpoint never switches live, so the pick waits for the
next turn:

- `busy`: Neo is processing on Sonnet, Thinking: Off.
- `picked-while-busy`: after picking Busy Target and Medium thinking, the pill
  reads Busy Target, Thinking: Medium with "switches next turn", and the
  session's queued switch carries `think16k`.
- `applied`: once the reply ends, Neo runs Busy Target with `think16k` and the
  "switches next turn" label is gone.

Evidence: `$RUN/evidence/neo-model-busy.json` and `<step>.png`. On a build
without the fix `picked-while-busy` fails: the pill shows Thinking: Off and the
queued switch has no thinking level, although the saved preference says
`think16k`.
