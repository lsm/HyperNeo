# Clearing a draft while another client edits

Use Bun 1.5.0 and set `TMPDIR` to the assigned scratch directory. Set `OUT`
to a fresh absolute evidence path.

```sh
HYPERNEO_SPACE=off bash .claude/skills/verify/proof-run.sh "$OUT" \
  .claude/skills/verify/session-draft-clear-race.ts
```

Two WebSocket clients share an isolated session. The helper holds a clear just
before its database call and lets the other client save a new draft or stage
more dictation. Both stale RPC clears must report `cleared: false`. A send racing
with a later edit must acknowledge the message and also preserve the edit.

A matching typed clear must preserve staged dictation. A matching composed
clear removes both parts, and sending the composition with extra text consumes
only its staged dictation. A matching clear also works on a saved draft that
exceeds the recovery text limit. Read the visible drafts and replies in
`draft-clears.json`. The job processor stays stopped, so no model runs.
