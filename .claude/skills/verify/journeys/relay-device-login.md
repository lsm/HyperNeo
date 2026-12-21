# Sign in to Relay from a headless daemon

Use a loopback Go Relay core with a registered OAuth client and the isolated
daemon data directory from the Verify skill. Run the shipping command with
`HYPERNEO_RELAY_ORIGIN` and `HYPERNEO_RELAY_CLIENT_ID` set for that core.

1. Run `hyperneo remote login`. Confirm it shows the core's verification
   page and a one-time code. Open the page in a browser and enter the code.
2. Cancel the first command with Ctrl-C. Expect a cancellation message and
   no account file. Run the command again and check that it offers a new code.
3. With a real identity provider configured on the isolated core, finish
   approval in the browser. Expect the command to exit zero. Confirm that
   `relay-account.json` has mode 0600 without printing its contents. Start the
   isolated daemon with the same data directory and Relay origin. Unset
   `HYPERNEO_RELAY_ACCOUNT_TOKEN_FILE` in both the daemon and CLI environments.
   Run `hyperneo pair --qr` against that daemon's session door and confirm the QR
   has a Relay join invitation. Scan it and complete pairing to exit zero.
4. In a fresh unsigned-in directory with the Relay origin set and no HTTPS
   Tailscale address, run `hyperneo pair --qr`. Expect sign-in and typed-code
   guidance with exit 1. Repeat with a malformed saved account file. With an
   available HTTPS address, confirm QR pairing still offers that address.

Without a configured provider, record the code and cancellation results and
the unsigned-in recovery checks.

Start from a clean directory. Record the number of code prompts, OAuth
requests, account files and QR results plus the exit statuses. Do not record
the codes, tokens or QR payload.
