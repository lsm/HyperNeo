# Make a Desktop starter only when none is unarchived

Live check against the real Claude Desktop app. Use it when the starter path
changes when a starter is made or what Open says when none is running.

Use the scoped harness from `claude-open-through-starter.md`: real driver code,
`createClaudeSessionStarter` as `startSession`, `sessionsDir` pointed at a
private copy of the Desktop records for the throwaway folder only, refreshed
while the run is live, and provider-auth variables scrubbed from the child
environment. Wrap `spawn` to count `claude -p --session-id` calls named
`desktop-starter-*`. Use a stopped saved helper in scope, and stop Desktop's
process for it before each call if Desktop holds it as a spare.

1. No starter record in scope: call `openCurrentDesktopHelper`. Expect exactly
   one starter created and shown in Desktop, and the refusal "Open the HyperNeo
   starter in Claude Desktop and send it one word, then tap Open again."
2. Call it twice more with that starter unarchived and not started. Expect the
   same refusal at once and no new starter.
3. Mark that starter archived (in Desktop, or as `isArchived` in the private
   copy), then call it three times. Expect exactly one new starter in total and
   the same refusal each time.
4. Repeat 1 and 3 in one process with the same `deps`, as the daemon runs: the
   starter made in step 1 must not be reused once it is archived.
