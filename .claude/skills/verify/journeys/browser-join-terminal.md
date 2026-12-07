# Approve a browser join from the terminal

From the repo root, select the pinned Bun and run the isolated proof with a
fresh absolute evidence directory.

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/browser-join-terminal.ts
```

The helper starts the real daemon on a free loopback port. It creates synthetic
join requests through the daemon's DB Gateway while the browser routes are
being built. The source CLI connects over the real owner-only session socket.
No model mock or web bundle is needed for this terminal journey.

Check that the CLI lists the active requests with browser, address and seconds
left. Expired browser joins and phone requests stay off the list. Cancelling
leaves the request pending. Selecting the second request and typing its code
in lowercase with a hyphen exits 0. Only that requester can finish, and its new
credential opens the daemon WebSocket. Malformed input exits 1 and leaves the
request pending. A wrong code in the expected format exits 1 and denies the
request. An empty list exits 0. With terminal approval off, the command exits 1
and the request stays pending.

Expect exit 0, `passed: true` and `daemonStopped: true` in
`browser-join-terminal.json`. The wrapper removes the synthetic data and
retains the exit status. This exercises the terminal and signed completion
storage path. Browser join HTTP, cookie delivery and an SSH hop require
separate proofs.
