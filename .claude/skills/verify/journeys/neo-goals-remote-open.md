# Open a todo whose Claude session is on a paired daemon

Build web for the checked-out head, then run with the runtime and browser setup
in SKILL.md:

```bash
TMPDIR=/private/tmp NODE_PATH=<playwright node_modules> VERIFY_BROWSER=<chrome binary> \
  bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/neo-goals-remote-open.ts
```

Two isolated loopback daemons are paired. The second holds a synthetic Claude
Desktop record with Remote Control on. The first records one goal and one plain
matter, each with a running todo linked to that session, and one "needs you"
chat notice for it. No model is called.

The todo's Open button is clicked on the Goals tab (web, phone width, and the
desktop app's native link bridge) and in the inbox, and the notice's Open in
the chat (web and phone width). A Codex todo on the second daemon has no
remote link, so its Open must say which machine the chat is on. A todo whose Claude
session is on the first daemon's own machine must still open the local app from
the desktop app, and Remote Control from a phone. Every Claude click must reach the
session's Remote Control address, and none may hand this computer the
`claude://` link of a session it does not have. With the second daemon then
stopped, the row must say the chat did not open instead of offering a dead
button.

Pass when `neo-goals-remote-open.json` has `passed: true`; look at the
screenshots. A real Claude app and a real second computer are not exercised.
