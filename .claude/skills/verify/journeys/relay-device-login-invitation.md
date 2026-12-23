# Create a Relay pairing invitation after CLI sign-in

Use the Verify wrapper with a fresh daemon data directory and a loopback Relay
protocol fixture. Leave `HYPERNEO_RELAY_ACCOUNT_TOKEN_FILE` unset throughout.

1. Have the fixture issue a device code, then return a Bearer token only for a
   token request with that device code, its registered client ID and the device
   grant type, and require that token on endpoint registration. Run
   `hyperneo remote login`. Expect the verification prompt, one registration,
   sign-in success, exit 0 and `relay-account.json` with mode 0600.
2. Start the isolated daemon with the same Relay origin and data directory.
   Request a relay-only QR through the owner session door using
   `device.pair.create` with `kind: "human"`, `confirm: "two-way"` and
   `qr: "relay-only"`.
3. Assert the response includes that invitation's credential ID and that no
   second registration was sent. Record the request sequence, exit and HTTP statuses,
   invitation count and file mode. Keep tokens and QR contents out of evidence.

Use the [device authorization journey](relay-device-login.md) to verify
browser provider approval and phone pairing.
