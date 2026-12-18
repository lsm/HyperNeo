# Reopen a closed Desktop window

Build a release app from the candidate (`cargo tauri build --bundles app`). Debug
builds quit on close and cannot show this. A stub `binaries/hyperneo-<target>`
that sleeps is enough: the window and menu bar icon do not need the daemon.
Launch it with a fresh home and data directory, as
`desktop-release-sidecar.py` does, and keep the installed app as it was.

Drive the window and menu bar like a user. On a locked Mac, use a HyperNeo
desktop-control worker.

1. Click the red close button. The window hides and the Dock dot stays.
2. Click the app's Dock icon. The main window shows and takes focus.
3. Close the window again, then left click the menu bar icon. Its menu opens
   with Show HyperNeo, Hide HyperNeo and Quit, and the click does not show the
   window. Choose Show HyperNeo. The window shows.
4. Right click the menu bar icon. The same menu opens.

On the build before the fix, step 2 leaves the window hidden, and in step 3 a
left click shows the window with no menu.

Not covered: the signed release app and the Windows tray.
