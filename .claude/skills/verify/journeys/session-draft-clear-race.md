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
only its staged dictation. A matching clear also works for an archived session
or a saved draft that exceeds the recovery text limit.

To exercise the regular message composer, build the web bundle from the same
tree (`bun run build --outDir "$WEB_DIST"` in `packages/web`). Use Playwright's
installed Chromium or set `VERIFY_BROWSER` to a Chromium executable. Put
Playwright on `NODE_PATH` if it is installed outside the checkout, and pass the
absolute web bundle directory as the last argument to the proof command above.
The browser clears the composer while the second client edits. After the
rejected clear returns, the server must still hold the second client's draft.

Read the visible drafts and replies in `draft-clears.json`. The job processor
stays stopped, so no model runs.
