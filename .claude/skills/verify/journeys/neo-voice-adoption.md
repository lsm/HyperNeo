# Neo recovers and clears a voice draft

Use the shared resource, pinned Bun and Chromium setup in `SKILL.md`. Build the
web bundle for the current head. Pick free daemon and mock ports, export
`VERIFY_PORT` and `VERIFY_MOCK_PORT`, then set `OUT` to an absolute evidence path.

```sh
mkdir -p "$OUT"
bash .claude/skills/verify/with-run.sh bash -ec '
  export HYPERNEO_DATA_DIR="$RUN/data"
  trap '\''cp -R "$RUN/evidence/." "$1/"'\'' EXIT
  .claude/skills/verify/launch.sh "$VERIFY_PORT" "$RUN"
  .claude/skills/verify/doctor.sh "$VERIFY_PORT" "$RUN" > "$RUN/evidence/doctor.log"
  node .claude/skills/verify/neo-voice-adoption.mjs
' proof "$OUT"
```

The helper stages a transcript through the daemon's append RPC. The paired
browser must show the trimmed text in the empty Neo composer. Clearing it must
compare against that text and leave the composer empty after reload. When a
second transcript arrives while the human is typing, the typed text must remain.
Check the two screenshots and `neo-voice-adoption.json` in the saved evidence.
This starts at the daemon's transcript handoff. Microphone capture is covered
by the voice submit context matrix.
