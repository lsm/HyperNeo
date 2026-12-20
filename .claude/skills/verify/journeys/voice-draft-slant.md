# Chinese voice draft slant

Build the current web checkout and serve it with the isolated verify launcher.
Use a fresh scratch TMPDIR and an unused VERIFY_MOCK_PORT. Run once per engine
with Playwright's installed browser or set VERIFY_BROWSER to the matching
executable.

```sh
VERIFY_ENGINE=webkit VERIFY_ASR_SCENARIO=--cjk-draft VERIFY_KEEP_RUN=1 \
  bash .claude/skills/verify/with-run.sh \
  bash .claude/skills/verify/voice-final-prefix.sh 19871 webkit

VERIFY_ENGINE=chromium VERIFY_ASR_SCENARIO=--cjk-draft VERIFY_KEEP_RUN=1 \
  bash .claude/skills/verify/with-run.sh \
  bash .claude/skills/verify/voice-final-prefix.sh 19871 chromium
```

The fixture supplies synthetic PCM to the web app's recorder. Two recordings
use the real daemon relay and a fake recognizer. Both start with finalized
Chinese text. The first continues in Chinese and the second mixes Chinese
and English.

The browser captures each composer, then compares clipped glyph pixels against
the same glyphs forced upright. This catches CJK fallback fonts drawing upright
glyphs even when the computed font style is italic. Both finalized samples must
match their upright controls. The Chinese draft in each recording and the
English draft in the mixed recording must differ from their upright controls.
The draft and finalized text must use different colors.

Retain the two screenshots and the five comparison results per engine, then
remove the stopped synthetic runs. WebKit covers the rendering engine used
by Safari and the desktop app. The fixture uses synthetic capture in both engines.
