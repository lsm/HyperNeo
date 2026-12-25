# MCP OAuth registry row protection

Run the shared isolated daemon proof with no model or browser:

```bash
bash .claude/skills/verify/proof-run.sh /absolute/evidence/mcp-oauth-registry-auth \
  .claude/skills/verify/mcp-oauth-registry-auth.ts --verify "$(git rev-parse HEAD)"
```

The proof creates a plain row through the registry RPC and restarts the daemon.
The helper imports an HTTP server with `workspace.add` and
seeds synthetic OAuth metadata directly because this slice has no connect RPC.
Adding the workspace again with a changed URL or a missing file leaves that
row unchanged. Deleting the plain row succeeds. A final restart preserves the
OAuth metadata, and a registry delete then removes the
OAuth row through the fenced remove operation (see the `remove` proof in
[mcp-oauth-connect](mcp-oauth-connect.md)).

Require exit 0 and `pass: true` in `mcp-oauth-registry-auth.json`. The evidence
covers daemon startup, workspace import and the registry RPC. It uses no
provider, grant, SDK session or web UI.
