## Claude Desktop mods bridge: queue and stop on a new Desktop engine

Read shared `SKILL.md` first. Use this before adding a Desktop engine version to
`CLAUDE_DESKTOP_MODS_ENGINES`, and after changing how the bridge names its
session owner. It starts one real throwaway Claude session, so run it only when
a human has asked for the live check.

```bash
ENGINE="$HOME/Library/Application Support/Claude/claude-code/<version>/<build>/claude.app/Contents/MacOS/claude"
RUN=$(mktemp -d /private/tmp/hn-mods-engine-XXXXXX)
NODE_ENV=test bun .claude/skills/verify/claude-desktop-mods-engine-live.ts \
  --attended "$ENGINE" "$PWD" "$RUN/evidence"
```

The helper runs the mods runtime and control in-process with a private DB and
connection file. It launches Desktop's bundled engine the way Desktop does
(stream-json over stdin) with the Desktop entrypoint, loads this repo's plugin
with `--plugin-dir`, and disables both installed plugin names for that session
only. Real Desktop settings, the live daemon and its connection file are
untouched.

It covers a session Desktop starts, where Desktop's engine and a headless
`claude -p --resume` of the same session both load the bridge. After the first
turn it runs one such headless turn, then queues a long turn, queues two
messages behind it, withdraws one and stops the long turn.

It passes and prints `PASS` when `evidence/observed.json` shows:

- the registration has `entrypoint: claude-desktop` and the version named by
  the engine path's `claude-code/<version>/` segment;
- `headlessTurn` has one unretired instance owned by the registered pid, the
  same instance as before, and no refused exchanges in the next 5 seconds;
- `withdraw` returns `withdrawn: true` and the withdrawn token never appears in
  the transcript;
- `stop` on the long busy turn returns `{ ok: true, value: { stopped: true } }`
  and the last `turn.complete` has `reason: aborted`;
- the kept queued token reaches the session transcript as input. The model may
  decline peer input, so its reply is not checked.

This proves the engine's mods API, not Desktop UI rendering.
