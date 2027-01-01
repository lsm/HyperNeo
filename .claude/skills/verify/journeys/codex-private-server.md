# Codex Desktop started before the bridge

Run [the setup approval journey](codex-setup-approval.md) on macOS. Keep the
temporary directory short enough for the Unix socket.

The fixture starts with sharing enabled. At the next login, Desktop has already
started its own app-server. The daemon restores the bridge address and finds the
managed server healthy. Check the dashboard for one setup card. No quit or open
command should run before the answer.

Approve in the fixture. Expect one reopen and no card on the next boot.
The fixture keeps an unrelated server and a different Desktop command running
to check that neither triggers a repair. Look for `privateServerCards: 1`,
`approvedReopens: 1` and `repeatCards: 0` in the JSON output.

This covers the daemon and card through RPC with simulated host commands.
It does not relaunch a live app or exercise a phone.
