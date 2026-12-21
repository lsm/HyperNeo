# Keep the Desktop starter warm past the idle stop

Live check against the real Claude Desktop app; there is no synthetic fixture
for it. Use it when the daemon changes how it keeps a starter running, as in
the warm-starter design (`docs/design/claude-desktop-warm-starter.md`).

A running, Desktop-owned starter session that a person started by sending it
one word must already exist. Build scoped driver `deps` like the production
wiring in `rpc-handlers/family-operations/drivers.ts` (real home, private copy
of the Desktop records refreshed live, provider-auth variables scrubbed from
child environments), then run `createStarterKeepalive` from
`drivers/claude-starter-keepalive.ts` with those deps instead of the
production `starterKeepaliveChecks` wrapper. It has no timer of its own, so
call `check()` once a minute as the todo sweep does, and log every check.

Hide the Desktop window and leave everything alone. Desktop stops a used
session 1800 s after it goes idle; the keep-alive turn must arrive before
that. Run past the point where Desktop would have stopped the starter, then
confirm all three:

- the keep-alive turn was delivered about 25 minutes after the last transcript
  write (send receipt `ok`, transcript mtime advanced, `Reply only: ok` in it);
- Desktop logged a fresh idle timeout for the starter after that turn;
- the starter still has a pid in `claude agents`, never dropped.

A starter that was busy at a check must get its turn 25 minutes after the
turn ended, not after the check that saw it busy; a spare starter, a starter
Desktop does not own, and one with no transcript are never sent to.
