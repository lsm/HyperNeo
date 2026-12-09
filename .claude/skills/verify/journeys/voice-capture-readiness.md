# Show the voice waveform after microphone audio is flowing

Follow the Verify skill for the pinned Bun, isolated daemon and Chromium setup.
Build the web app from the checkout under test.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/voice-submit-matrix.ts capture-readiness
```

The helper pairs the Neo and session web composers and runs desktop click
and phone viewport touch cases in Chromium. It feeds a synthetic tone through
the browser audio graph and holds the source disconnected. The waveform and
stop control must stay hidden, and the mic must show a cancellable spinner.

The second start connects the source, checks the waveform readiness delay,
then stops into the draft under CPU and network throttling. The synthetic ASR
holds the final reply. During that wait the waveform must disappear and the
mic must stay locked behind a disabled Transcribing button, except in the
offline cases, where the saved recording resends in the background and leaves
the mic free. Once the reply is
released the mic must start another capture. The waveform must fill 25 bars, or the full row if narrower, in 650 ms even
when animation callbacks are spaced 50 ms apart.

Check the screenshots, `capture-readiness.json` and an exit code of 0. The
Stop cases verify that capture uploads no audio before stop, except that the
Neo composer streams live audio when a live provider is set, and check that the
transcript lands in the draft. A Neo Send case checks one
durable send. Two cases disconnect the app gateway during capture, verify that
stop saves the recording, then reconnect and wait for transcription recovery.

The Neo Stop then Send case delays the saved clip's cleanup after the
transcript appears and verifies that Send still submits the draft once.
