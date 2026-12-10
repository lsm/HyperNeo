# Desktop window on another macOS desktop

Use a signed HyperNeo Desktop build with the exact pinned driver and its own
test daemon. Use a Mac where only that HyperNeo Desktop instance is running:
the app registers a system-wide shortcut during setup. Check the installed
build through the worker's normal `desktop.call` path.

1. Put two windows from the same test app on different macOS desktops on one
   display. List their native IDs and Spaces with
   `swift .claude/skills/verify/desktop-spaces.swift "Google Chrome"`.
2. From the worker, call `list_windows` for the app. Record the exact off-Space
   window ID and confirm the sibling is on the active Space. Leave the machine
   idle for at least five seconds before the next call.
3. In a single `get_window_state` call, request the off-Space window by its native
   ID. Save the response, elapsed time, and screenshot if returned. List the
   Spaces again to confirm that the target transitioned to the active Space.
4. Pass when the original call returns the exact target with a populated
   accessibility tree and the active Space changes. A raise, an empty snapshot,
   or a separate read after the switch does not pass.
