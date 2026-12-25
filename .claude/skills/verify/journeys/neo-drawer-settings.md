# Reach settings from the Neo drawer

Build the web bundle, then run the isolated daemon and installed browser on a
free port:

```sh
cd packages/web && bun run build && cd ../..
bash .claude/skills/verify/drawer-settings-link.sh 9489 /absolute/screenshot-directory
```

A synthetic paired browser, at web, desktop-app and phone sizes, opens the
drawer, follows **Devices & all settings** to Remote access in the same window,
and returns with **Back to Neo**. The desktop-app size stubs the native bridge,
so it covers the desktop layout, not the native shell.
