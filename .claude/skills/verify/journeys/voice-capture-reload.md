# Keep a web recording that a reload cut off

Follow the Verify skill for the pinned Bun, isolated daemon and Chromium setup.
Build the web app from the checkout under test.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/voice-submit-matrix.ts capture-reload
```

The helper records about two seconds of a synthetic tone in the Neo composer,
then reloads the page without pressing Stop. While recording, the browser's
`hyperneo-voice-audio` database must hold at least four capture blocks. Right
after the reload the blocks must still be there, with no pending recording and
no transcription request, because the capture is not yet abandoned.

After more than 30 seconds the helper reloads again. The capture must become a
pending recording and reach the batch ASR fixture with at least as many audio
bytes as were logged. Once the transcript lands in the draft, the outbox and the
capture blocks must be empty.

Check `capture-reload.json`, both screenshots and an exit code of 0.
