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
as `kind: remote` and `protocol: mcp`. The tool catalog shows one tool,
`mcp.hyperneo-operations.verify_lookup`, with the partial listing reason
"MCP tools only". The skill catalog shows the disabled skill `summarize`
with its description and the enabled skill `draft`. `session-mcp.png`
shows the expanded details.

The first Codex turn uses the full catalog. In the expanded details, turn
off `hyperneo-operations` and `draft` and check both receipts say the
choice applies to the next query. `session-choices.png` captures the
receipts. On the second turn the synthetic Codex server must receive
overrides excluding `verify_lookup` and `draft`. Then restore both
choices. The third turn must use the full catalog, and its submission
must omit both choice fields and the degradation opt-in. See
`native-turns.jsonl` and `submissions.json`. Append `--choices-rpc` after
RELEASE-NAME to run the same delivery check through the public RPC without
a browser.

The proof also checks the tool row, the run's token totals and the context
ring at 42%. The ring uses the window Codex reports, not the catalog's.
A second turn compacts without a new sample; the ring must then read
"Context usage unavailable" instead of keeping 42%.
`observed.json` lists what the hub emitted and what reached the session.
`hub-frames.json` keeps every hub frame. Screenshots show the chat after
creation and after the turn.

Before catalog reads, the same OXAP release shows the MCP server and the
context ring, while the tool and skill sections are absent.
