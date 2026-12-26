# Check the web and desktop app icon

The icon is visible in the browser tab, the desktop installer and the installed
app. Compare each with the previous commit's files, on light and dark
backgrounds.

1. Build web, launch an isolated daemon, and fetch `/favicon.svg` from it. Check
   that `/` links it and that it matches `packages/web/public/favicon.svg`.
2. Render it at 16 px beside a tab title.
3. Render `packages/desktop/src-tauri/icons/icon.ico` (Windows) at 96, 48, 32
   and 16 px.
4. On macOS, put `icons/icon.icns` in a throwaway `.app` bundle
   (`CFBundleIconFile`) and save `NSWorkspace.shared.icon(forFile:)` to a PNG.
   This is what Finder, the Dock and the disk image window draw, including the
   system's own material effects.

Screenshot with headless Chrome. This does not prove a built installer; use a
release build for that.
