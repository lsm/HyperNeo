# Neo question card looks like the phone's

Build web first. Then capture one open choice question (recommended option,
bullets, a file reference) at 390 and 1280 pixels in light and dark:

```bash
VERIFY_PLAYWRIGHT=<playwright package dir> .claude/skills/verify/question-card-look.sh "$OUT" after
```

The script launches its own isolated daemon on free random ports, seeds only
its temporary DB, checks the three option rows and the recommended option's
button, writes `<label>-<width>-<light|dark>.png` to `$OUT`, and stops the
daemon on exit, even on failure. Run it with label `before` on a build of the
base commit to compare.

For a side-by-side, pass the PNGs (and any phone screenshot) to the sheet:

```bash
VERIFY_PLAYWRIGHT=<playwright package dir> node .claude/skills/verify/question-card-sheet.mjs \
  "$OUT/sheet.png" "Before light=$OUT/before-390-light.png" "After light=$OUT/after-390-light.png"
```

The phone's card is `AskQuestionView` in neo-ios `Neo/Views/AskEntryCardView.swift`;
its `Tools/verify/seed-choice.py` and `sim.sh` capture the same kind of question.
