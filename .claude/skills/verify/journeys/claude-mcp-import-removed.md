# No MCP import from Claude configuration

Build web, then run `bash .claude/skills/verify/claude-mcp-import-removed.sh "$EVIDENCE"`.
It seeds a server imported earlier, adds one by hand and puts a `.mcp.json` in a Space
workspace. Require: adding the workspace imports nothing, `mcp.imports.refresh` is gone, the
Space tools page has no "Refresh imports" button, and a new session connects to both the
earlier imported server and the manual one. Evidence: `claude-mcp-import.json` and
`space-tools.png`.
