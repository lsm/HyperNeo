## Claude Desktop mods bridge: queue and stop on a new Desktop engine

Read shared `SKILL.md` first. Use this before adding a Desktop engine version to
`CLAUDE_DESKTOP_MODS_ENGINES`. It starts one real throwaway Claude session, so
run it only when a human has asked for the live check.

```bash
ENGINE="$HOME/Library/Application Support/Claude/claude-code/<version>/<build>/claude.app/Contents/MacOS/claude"
RUN=$(mktemp -d /private/tmp/hn-mods-engine-XXXXXX)
NODE_ENV=test bun .claude/skills/verify/claude-desktop-mods-engine-live.ts \
  --attended "$ENGINE" "$PWD" "$RUN/evidence"
```

The helper runs the mods runtime and control in-process with a private DB and
connection file. It launches Desktop's bundled engine the way Desktop does
(stream-json over stdin) with the Desktop entrypoint, loads this repo's plugin
with `--plugin-dir`, and disables the installed copy for that session only.
Real Desktop settings, the live daemon and its connection file are untouched.

It passes and prints `PASS` when `evidence/observed.json` shows:

- the registration has `entrypoint: claude-desktop` and the version named by
  the engine path's `claude-code/<version>/` segment;
- `queue` returns `ok: true` and the queued reply token appears in the session
  transcript;
- `stop` on a long busy turn returns `{ ok: true, value: { stopped: true } }`
  and the last `turn.complete` has `reason: aborted`.

This proves the engine's mods API, not Desktop UI rendering.
