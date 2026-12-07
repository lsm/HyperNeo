# Desktop window on another macOS desktop

Run this on an unlocked Mac with the Developer ID identity of team P5R65T296V in
its keychain, where the app's window sits on another desktop (Space) than the
current one. Leave the keyboard and mouse idle for at least five seconds before
the read and throughout the run. It quits no app.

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

Set `VERIFY_DRIVER_ARCHIVE` to a local candidate archive for pre-release proof.
The extracted driver must match the SHA-256 in the current checkout's pin.

The helper signs a copy of the fixture host and the pinned driver as in the
desktop-driver-private-channel journey, lists the app's windows through the
host, and reads the chosen window whose `on_current_space` is false while the
Mac is idle. The fixture uses the production idle check and read deadline.
Pass requires a Space switch and a populated accessibility tree for the exact
target from that same read. The helper writes `read.png` when macOS permits
capture, and records the screenshot error otherwise. Timing, element count and
the Space observations are in `desktop-off-space.json`.
