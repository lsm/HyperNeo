# A Claude Desktop worker keeps its requested model

Read the shared verify skill. Run:

```bash
VERIFY_CLAUDE=/absolute/path/to/installed/claude TMPDIR=/private/tmp \
  bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/claude-worker-model.ts
```

The helper starts an isolated daemon and runs the installed `claude -p` against
a loopback model server that echoes the requested model. The synthetic home's
Claude default is Sonnet; `work.start` asks for Opus at high effort. Only the
Desktop import is synthetic: it writes a session record with the model copied
from the first transcript turn, as the app does.

Check `observed.json`:

- The preparation turn, the first task and a later `work.send` all reach the
  model server as Opus with high effort, and `work.status` reports the same.
- After the session record's model changes to Haiku, as when a person switches
  it in the app, the next `work.send` runs on Haiku.

This does not prove the model the real Desktop app uses for its own turns.
