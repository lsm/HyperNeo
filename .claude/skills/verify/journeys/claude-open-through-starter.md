# Open a stopped helper through a running Desktop starter

Live check against the real Claude Desktop app; there is no synthetic fixture
for it. Use it when the helper open path changes how a stopped saved helper is
started, as in the warm-starter design (`docs/design/claude-desktop-warm-starter.md`).

A running, Desktop-owned starter session that a person started by sending it
one word must already exist, with its saved record under the daemon's starter
folder. Build scoped driver `deps` like the production wiring in
`rpc-handlers/family-operations/drivers.ts` (real home, real Desktop records
dir, `createClaudeSessionStarter` as `startSession`), but point `sessionsDir`
at a private copy of the records for the throwaway folders only, refresh it
while the run is live, and scrub provider-auth variables from the child
environment so `claude --desktop` handoffs keep account auth.

With a stopped saved helper in that scope, call `openCurrentDesktopHelper`.
Expect the helper running again, owned by Desktop, in well under 30 seconds.

With no starter record in scope, expect one new starter and the refusal "Open
the HyperNeo starter in Claude Desktop and send it one word, then tap Open
again.", and an immediate second call to retry at once instead of reporting
the ten-minute wait.

A real phone tap on Open and a Remote Control link that opens on it need the
live daemon; record them separately after deploy.
