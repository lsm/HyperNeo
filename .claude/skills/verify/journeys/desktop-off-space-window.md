# Desktop window on another macOS desktop

Run this on an unlocked Mac with the Developer ID identity of team P5R65T296V in
its keychain, where the app's window sits on another desktop (Space) than the
current one. Do not touch the keyboard or mouse while it runs. It quits no app.

```bash
swift .claude/skills/verify/desktop-spaces.swift Firefox
APPLE_SIGNING_IDENTITY=<identity name or SHA-1> \
  bash .claude/skills/verify/desktop-off-space.sh "$RUN/evidence" Firefox [window-id]
```

`desktop-spaces.swift` lists the app's windows with their Spaces and the active
Space; at least one ordinary window must be on a Space other than the active one.
Pass a window id to pick one on an ordinary desktop rather than a full-screen Space.

The helper signs a copy of the fixture host and the pinned driver as in the
desktop-driver-private-channel journey, lists the app's windows through the
host, and reads the chosen window whose `on_current_space` is false while the
host treats the person as away. Pass prints `desktop off-space read PASS
space_switched=True on_current_space_after=True`: the active Space changed and
the window is now on it. The fixture build forwards `fixture_away` to the real
driver, which refuses that read, so the helper reads the raised window again
for `read.png`. The freshly signed driver copy has no Screen Recording grant
unless the Mac gave it one; then `image=False` and `screenshot_error` in
`desktop-off-space.json` says so. The JSON also keeps the windows, Spaces and
replies.

The pinned driver switches the desktop only when the app has no window on the
current desktop. An app with a window on both, such as Chrome or Safari with a
window on the active desktop, is brought forward without a desktop switch.
