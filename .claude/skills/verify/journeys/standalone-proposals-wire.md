# Approve or decline a standalone proposal

Use the shared Verify skill to build web assets for the current commit and select
an installed Chromium and Playwright. Run the proof through the isolated wrapper.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/standalone-proposals-wire.ts --web
```

Neo proposes through its operations MCP tool. The human snapshot shows an open
standalone card and zero matters. The driver checks that a retry returns the same
card, a competing key is refused, and chat approval leaves the card open. A
revision needs a human reply to the open card and keeps its title, key and button labels. Button yes opens
one matter. When competing work appears before approval, stale yes leaves the
proposal open and button no closes it without changing either matter.
The shared approval helper reports why the stale approval was refused.
A proposal named like an open session request keeps its own card and opens a
separate matter on approval.

On a Mac with Calculator installed, add `--desktop-app` to check app consent.
A retry with a changed app list is refused. Revising the card after a chat reply keeps the same app
disclosure, an unchanged retry returns that card, and approval retains the app.

The paired Chromium client sees the revised request and original buttons, then
clicks the visible labeled buttons. The snapshot shows only the approved matter
with its revised request. Retain
`standalone-proposals-wire.json`, the before and after screenshots, the proof log
and the wrapper's exit status. Omit `--web` for the MCP and WebSocket checks alone.
