# Nightly Neo operations grant

Use the shared isolation and pinned Bun in `../SKILL.md`. The proof starts an
isolated daemon and connects a real MCP client over its loopback operations
listener. It uses a fresh database and needs no model or provider credentials.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-nightly-operations-grant.ts
```

A synthetic nightly session inherits Neo's tools with the chat and speech
tools omitted. It saves a memory that root Neo can read. Direct chat publishing
through `invoke` is refused and the nightly session gets the audit entry.
The server refuses issuance for ordinary sessions and a nightly
session with an unrelated parent. Swapping MCP session IDs, revoking a grant
and ending the nightly session all yield HTTP 401. A stale revoke leaves a
replacement grant usable.

Check the wrapper exit code and the counts in `nightly-operations-grant.json`.
This journey covers grant issuance and use. Desktop launch and scheduling
have their own journeys.
