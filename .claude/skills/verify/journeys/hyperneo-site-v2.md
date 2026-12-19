# The second hyperneo.ai site works on desktop, phone, keyboard and reduced motion

The black-and-white site under `site-v2/` is static files with no build. It
needs no daemon, so this journey skips the isolated-daemon setup in
[Verify](../SKILL.md); it still needs the browser dependencies from there. Keep
the browser, its profile and the evidence directory on the internal disk under
your home folder, never on an external volume. Run from the repo root.

```sh
VERIFY_BROWSER="$CHROMIUM" NODE_PATH="$PLAYWRIGHT_MODULES" \
  node .claude/skills/verify/hyperneo-site-v2.mjs site-v2 "$EVIDENCE"
```

The helper serves `site-v2/` on a free loopback port and stops it at the end.
Without an evidence argument it writes to a new temporary directory. It fails
on any console error, failed request or request that leaves the page's own
origin, and on a malformed path that does not get a 400. It checks:

- desktop (1440 × 900): the story plays on its own, Pause holds it (on step 3
  the drawing stays still too), each step
  button shows its step with one caption at a time, the story resumes on its
  own after a step click, and nothing overflows sideways;
- phone (iPhone 13): the same steps and no sideways overflow;
- every example chip becomes a todo; approving each card brings all five to
  done, and Not now on a desktop action leaves it undone and says so;
- keyboard: Tab reaches the step buttons, Pause and the composer, `/` focuses
  the composer, and a typed ask reaches done;
- reduced motion: the story holds still with no Pause button, the step
  buttons still show each step, and the demo still completes.

Look at `desktop-first.png`, `phone-first.png`, the `*-story-N.png` steps and
the `*-play-card.png` and `*-play-done.png` pairs.
