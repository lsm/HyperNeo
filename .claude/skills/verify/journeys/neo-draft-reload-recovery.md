# Neo restores an unsaved draft after a reload

Use the shared resource, pinned Bun and Chromium setup in `SKILL.md`. Build
the web bundle for the current head. Pick free daemon and mock ports, export
`VERIFY_PORT` and `VERIFY_MOCK_PORT`, then set `OUT` to an absolute evidence path.

```sh
mkdir -p "$OUT"
bash .claude/skills/verify/with-run.sh bash -ec '
  export HYPERNEO_DATA_DIR="$RUN/data"
  trap '\''cp -R "$RUN/evidence/." "$1/"'\'' EXIT
  .claude/skills/verify/launch.sh "$VERIFY_PORT" "$RUN"
  .claude/skills/verify/doctor.sh "$VERIFY_PORT" "$RUN" > "$RUN/evidence/doctor.log"
  node .claude/skills/verify/neo-draft-reload-recovery.mjs
' proof "$OUT"
```

The paired browser types a draft while its initial draft-save messages are
dropped. Before reload the daemon must still have no saved draft. After reload
one real recovery RPC must persist the trimmed draft and the composer must show
the original text, including its whitespace. See `recovered-draft.png` and
`neo-draft-reload-recovery.json`. This journey does not send a message.
