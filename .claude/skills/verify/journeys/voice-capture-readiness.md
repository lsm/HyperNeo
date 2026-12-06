# Show the voice waveform after microphone audio is flowing

Follow the Verify skill for the pinned Bun, isolated daemon and Chromium setup.
Build the web app from the checkout under test.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/voice-submit-matrix.ts capture-readiness
```

The helper pairs the real Neo web composer and runs both desktop click and
phone viewport touch cases in Chromium. It feeds a synthetic tone through the
real browser audio graph and holds the microphone source
disconnected from the audio graph after permission is granted. The waveform
and stop control must stay hidden and the mic position must show a cancellable
spinner. Cancel must preserve the draft and send no audio for transcription.

After a second start the helper connects the source to the graph, checks the
waveform delay, then stops into the draft with Chromium CPU and network
throttling enabled. The synthetic ASR holds the final reply. During that wait
the waveform must disappear and the mic must start another recording. Releasing
the first reply must keep the new capture running and put the transcript in the
existing draft with no message sent. Check `capture-readiness.json`, the startup screenshots and an
exit code of 0. The previous composer fails by keeping the mic locked while ASR is held. If the harness terminates the browser helper,
`capture-readiness.json` contains any results collected before termination and
the wrapper exits nonzero.
