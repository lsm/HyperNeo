# Finalized speech stays stable while recording

Build the current web checkout. Use Bun 1.5.0 and the isolated verify launcher:

```sh
VERIFY_BROWSER=<installed-chromium> VERIFY_PLAYWRIGHT=<playwright-package-path> \
VERIFY_SYNTHETIC_MIC=1 VERIFY_KEEP_RUN=1 \
bash .claude/skills/verify/with-run.sh bash .claude/skills/verify/voice-final-prefix.sh 19871 after
```

Use a fresh scratch TMPDIR and a free VERIFY_MOCK_PORT. Repeat with
VERIFY_THEME=dark; VERIFY_REDUCED_MOTION=1 checks the immediate reveal mode.
Retain evidence outside the run, then remove the stopped synthetic run.

The synthetic microphone streams PCM to the real daemon and threaded relay.
The ASR fixture emits thirteen characters, replaces the third character, finalizes
only the first five, then supplies a new draft tail without ending capture.
The browser records every animation frame and captures the recording composer.

Pass: the initial thirteen characters finish revealing; the correction changes
immediately with no hidden tail; the final prefix is upright in the body color;
the remaining draft is gray and italic. The recording controls remain available
until the helper cancels. The helper prints frame counts and fails nonzero on
any mismatch. Evidence includes the screenshot and sampled computed styles.
Before the fix, the correction hides eleven characters and no finalized prefix
is identifiable. Light and dark screenshots demonstrate the corrected boundary.

The session composer uses the same preview and receives finalText through
InputTextarea. The desktop embeds this web UI; this journey proves browser
rendering, not native desktop packaging or microphone permissions. Mobile clients
can adopt optional finalText on voice.stream.text independently. text remains the
complete transcript, and isFinal still signals stream completion, never an ASR
segment boundary.

For a correction while earlier characters are still fading, rerun with
VERIFY_ASR_SCENARIO=--fade-correction. The fixture changes abc to abX after
420 ms. The browser must observe b continuing its partial opacity after the
correction and reaching full opacity without another ASR update. This catches
both a stopped fade and a premature jump to full opacity. Before the settlement
fix the browser exits 1; all outstanding character fades must settle independently.
