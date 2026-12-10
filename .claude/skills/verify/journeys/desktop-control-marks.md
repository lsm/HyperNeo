# Desktop controls follow desktop.changed marks

Session chat's desktop controls read `desktop.status` on load and again only
when the daemon publishes a `desktop.changed` mark for that worker. The 5 s /
30 s timer runs only against a daemon whose `markKinds` lacks `desktop`.

```bash
cd packages/web && bun run build && cd ../..
VERIFY_BROWSER=<installed Chromium> NODE_PATH=<directory containing playwright> \
  TMPDIR=/private/tmp bash .claude/skills/verify/desktop-control-marks.sh /absolute/evidence/dir
```

The helper seeds the same running worker as `desktop-status.md` (stand-in
driver and Desktop socket), pairs a headless browser and opens
`/session/<worker>`. It records every `desktop.status` frame the page sends and
every `desktop.changed` frame it receives, stays idle for `VERIFY_QUIET_MS`
(40 s), then calls `desktop.stop` over RPC.

Pass means the script prints `desktop control marks journey: PASS`:

- `observed.json` shows every read after the first within 1 s of a received
  mark, and at least one read after the stop;
- the controls disappear once the daemon reports the worker `off`;
- screenshots `running.png` and `stopped.png`.

Negative control: build the web bundle with the timer-based `DesktopControl`
from before this journey; the helper exits non-zero with `desktop.status was
read without a desktop.changed mark` and about ten reads in 45 s.

Not covered: the Neo drawer copy of the controls, which shares the component.
