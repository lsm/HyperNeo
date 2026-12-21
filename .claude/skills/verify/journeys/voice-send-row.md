# A spoken message shows as soon as Send is pressed

Follow SKILL.md for the pinned Bun, resource check and browser setup. Build the
current web checkout first.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/voice-submit-matrix.ts send-row
```

Chromium records a synthetic tone while the local recognizer holds its final
words. A typed message goes first for comparison. After Send on a recording, the
message must be in the conversation with “Transcribing…” before any words arrive
and before anything is sent. Releasing the recognizer fills in the words under the
same request ID, then the stored message replaces the row exactly once. Cancel
removes the row. A refused quoted message stays as “Not sent” with its words until
its saved recording is deleted.

send-row.json records how long each message took to show. Inspect the
transcribing, sent and failed screenshots. The Resend and Delete controls stay on
the saved recording above the composer.
