# Desktop window on another macOS desktop

Run this on an unlocked Mac with the Developer ID identity of team P5R65T296V in
its keychain, where the app's window sits on another desktop (Space) than the
current one. Do not touch the keyboard or mouse while it runs. It quits no app.

```bash
swift .claude/skills/verify/desktop-spaces.swift Safari
APPLE_SIGNING_IDENTITY=<identity name or SHA-1> \
  bash .claude/skills/verify/desktop-off-space.sh "$RUN/evidence" Safari
```

`desktop-spaces.swift` lists the app's windows with their Spaces and the active
Space; at least one ordinary window must be on a Space other than the active one.

The helper signs a copy of the fixture host and the pinned driver as in the
desktop-driver-private-channel journey, lists the app's windows through the
host, and reads the first window whose `on_current_space` is false while the
host treats the person as away. Pass prints `desktop off-space read PASS
space_switched=True on_current_space_after=True image=True`: the active Space
changed and the window is now on it. Look at `read.png`: it must show the
window's real content, not a blank frame. `desktop-off-space.json` keeps the
windows, Spaces and replies.
