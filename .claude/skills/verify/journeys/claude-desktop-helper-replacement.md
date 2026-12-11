# A Desktop helper replaces failed and outdated helpers

Run the isolated [wake recovery command](claude-desktop-wake-recovery.md).
Expect the replacement to archive both legacy helpers, the helper with the
outdated brief, and the failed current helper. It then archives and reopens
a worker through the daemon's lifecycle handlers. The fixture stops the helper
before each action while a worker with Remote Control fills the estimated cap.
Like the real app, the fixture starts a session only on its first import. Expect
one new helper per action and the stopped one archived. Inspect `proof.log`,
`run-status.json` and `native-events.jsonl` for the helper IDs. The synthetic
fixture does not verify live Desktop.

Near the end, the live helper has Remote Control on and every new helper fails
to start. Archive two released workers. Expect both archived through the
live helper and one new helper tried, since the second archive falls inside the
ten-minute cooldown.

The archive fixture delays Desktop's archive record by six seconds after
helper delivery. Expect `neo.session.archive` to return `archived: true` in
the same request and `work.status` to read back `archived: true`.
