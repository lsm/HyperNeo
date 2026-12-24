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
desktop app's native link bridge) and in the inbox, and the notice's Open in the
chat (web and phone width). A phone gets the session's `https` Remote Control
address. A desktop hands the same session to Claude Desktop as
`claude://claude.ai/code/session_…`; a browser whose app does not take it says so
and opens the website on the next click. No click may hand this computer the
`claude://…/epitaxy/` link of a session it does not have.

A Codex todo on the second daemon has no remote link, so its Open must say which
machine the chat is on. A todo whose Claude session is on the first daemon's own
machine still opens the local app first from the desktop app, then its Remote
Control session there, and Remote Control from a phone. With the second daemon
stopped, the row must say the chat did not open instead of offering a dead
button.

Headless Chrome holds further input behind the app prompt it cannot show, so the
browser's second Open is a scripted click; its launch address is read from the
debugging protocol.

Pass when `neo-goals-remote-open.json` has `passed: true`; look at the
screenshots. The headless browser launches no real app, and a real second computer is not
exercised.
