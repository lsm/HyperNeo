# Desktop window on another macOS desktop

Run this on an unlocked Mac with the Developer ID identity of team P5R65T296V in
its keychain, where the app's window sits on another desktop (Space) than the
current one. Do not touch the keyboard or mouse while it runs. It quits no app.

```bash
swift .claude/skills/verify/desktop-spaces.swift "Google Chrome"
VERIFY_CURRENT_SPACE_SIBLING=1 APPLE_SIGNING_IDENTITY="$SIGNING_IDENTITY" \
  bash .claude/skills/verify/desktop-off-space.sh "$RUN/evidence" "Google Chrome" "$WINDOW_ID"
```

`desktop-spaces.swift` lists the app's windows with their Spaces and the active
Space; at least one ordinary window must be on a Space other than the active one.
Set `SIGNING_IDENTITY` to the identity name or SHA-1 and `WINDOW_ID` to a window
on another ordinary desktop. `VERIFY_CURRENT_SPACE_SIBLING=1` requires a visible
window from the same app on the active desktop of the target display before the read.
The helper fails this precondition if the driver omits the target display's active
Space ID.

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
