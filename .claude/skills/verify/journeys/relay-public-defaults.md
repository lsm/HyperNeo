# Sign in to the public relay without configuration

Use the Verify skill with a fresh daemon and data directory. Unset every
`HYPERNEO_RELAY_*` variable. This reaches `https://relay.hyperneo.dev`, so
send it no account, token or pairing code.

1. Before sign-in, run `hyperneo pair --qr` with no HTTPS Tailscale address
   (on a tailnet host, put a `tailscale` stub that prints `{}` first on
   `PATH`; otherwise it prints an address QR and waits). Expect sign-in and typed-code guidance with exit 1, and no `relay/`
   directory or `relay-endpoint.json` in the data directory.
2. Run `hyperneo remote login`. Expect the public relay's verification page
   and a one-time code. Cancel with Ctrl-C and expect no account file.
3. In a paired loopback browser, open Settings → Devices → Remote access and choose Turn on. Expect the
   public relay's sign-in page, with client ID `hyperneo` and a loopback
   `/callback` address. Close it and expect Off and Turn on.

Stop before approving with a provider. Do not record codes or callback query
strings.
