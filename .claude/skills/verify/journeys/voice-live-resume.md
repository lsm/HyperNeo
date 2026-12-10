# Resume live dictation after a dropped connection

Follow the Verify skill for the pinned Bun, isolated daemon and Chromium setup.
Build the web app from the checkout under test.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/voice-submit-matrix.ts live-resume
```

The helper switches the ASR fixture to streaming, pairs a browser and records a
synthetic tone in the Neo composer, then in a session composer. Live text from
the fixture must show in each composer while recording.

It then closes the app's WebSocket mid-recording. The app must reconnect, call
`voice.stream.resume`, keep streaming audio and keep showing live text. After
Stop, the fixture must have received exactly as many bytes as the browser
captured, over the streaming route, with no `voice.transcribe` request, and the
streamed transcript must land in the draft.

Check `live-resume.json`, the four screenshots and an exit code of 0.
