# OXAP Codex session info

Build the web bundle for the checkout. Use the shared isolation, the pinned
Bun and an installed Playwright browser. Supply the pinned OXAP release binary
for this platform and its release name.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/new/evidence-directory \
  .claude/skills/verify/oxap-codex-session-info.ts /absolute/oxap RELEASE-NAME
```

A synthetic Codex app-server runs one tool call, reports 54,000 of 128,000
context tokens and replies. The real hub carries the run to an isolated
daemon. Open the Session Started details and check that the attached
`hyperneo-operations` source appears under MCP Servers. The hub describes it
as `kind: remote` and `protocol: mcp`. `session-mcp.png` shows the expanded
details. On the pre-fix tree, the same hub descriptor produces an empty MCP
list in the panel.

The proof also checks the tool row, the run's token totals and the context
ring at 42%. The ring uses the window Codex reports, not the catalog's.
A second turn compacts without a new sample; the ring must then read
"Context usage unavailable" instead of keeping 42%.
`observed.json` lists what the hub emitted and what reached the session.
`hub-frames.json` keeps every hub frame. Screenshots show the chat after
creation and after the turn.

On the baseline the ring stays at "–" with the title "Context usage
unavailable" and the context assertion fails.
