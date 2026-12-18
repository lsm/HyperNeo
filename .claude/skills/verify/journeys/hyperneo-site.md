# The hyperneo.ai site works on desktop, phone, keyboard and reduced motion

The public site under `site/` is static files with no build. It needs no daemon,
so this journey skips the isolated-daemon setup in [Verify](../SKILL.md); it
still needs the browser dependencies from there. Keep the browser, its profile
and the evidence directory on the internal disk under your home folder, never on
an external volume. Choose a new absolute evidence directory outside the
checkout and run from the repo root.

```sh
VERIFY_BROWSER="$CHROMIUM" NODE_PATH="$PLAYWRIGHT_MODULES" \
  node .claude/skills/verify/hyperneo-site.mjs site "$EVIDENCE"
```

The helper serves `site/` on a free loopback port and stops it at the end.
Without an evidence argument it writes to a new temporary directory. It
fails on any console error, failed request or request that leaves the page's
own origin. It checks:

- desktop (1440 × 900) and phone (iPhone 13): the hero field draws and moves,
  and nothing overflows sideways;
- every example chip becomes a todo; approving each card brings all five to
  done, and Not now on a desktop action leaves it undone and says so;
- keyboard: Tab reaches the composer, `/` focuses it, and a typed ask reaches
  done;
- microphone, with Chromium's fake device: the level meter moves while
  listening, and two quick clicks and then Stop leave no live microphone track;
- reduced motion: the hero field holds still and the stage still completes.

Look at `desktop-first.png`, `phone-first.png`, `desktop-pointer.png` (the
lines open around the pointer) and the `*-stage-card.png` and
`*-stage-done.png` pairs. A real microphone still needs a human click; check
it by hand in a normal browser window: the lines open along the mark's split
while you speak, and stopping releases the microphone.
