# SDK transcript edits on slow storage

Use a fresh evidence directory for each case and the pinned Bun runtime.

```sh
proof=.claude/skills/verify
for edit in remove sanitize repair; do
  for method in access realpath readFile writeFile; do
    if [ "$edit-$method" = repair-access ]; then continue; fi
    bash "$proof/proof-run.sh" "$EVIDENCE/$edit-$method" \
      "$proof/sdk-transcript-edit-lag.ts" "$edit" "$method" || exit
  done
done
```

The fixture sends the same output removal request as the tool result card to
an isolated daemon. It checks the transcript and the session's saved removal
state. For SDK maintenance it invokes the edit entry points directly with
synthetic transcripts and a fresh daemon database.

The proof injects 1.2 seconds of latency into one filesystem operation at a
time. Each case must report zero synchronous calls and a longest heartbeat
gap below 500 ms. Cases use a workspace symlink to exercise canonical paths.
