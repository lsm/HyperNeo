# Wait for Relay device sign-in to expire

Use the Verify wrapper to run `hyperneo remote login` with a fresh data directory
against a loopback OAuth fixture. Set the Relay origin and client ID to the
fixture values. Record elapsed times, token request counts, CLI exit codes and
account file modes. Keep device codes and tokens out of the evidence.

1. Advertise a one-second lifetime and a one-second polling interval. Have the
   fixture return success for the token request at the polling boundary.
   Expect one token request, exit 0 and an account file with mode 0600.
2. Advertise a three-second lifetime and a two-second polling interval.
   Return `authorization_pending` on the first token request. Expect one
   token request, expiry guidance after at least three seconds, exit 1 and
   no account file.

This fixture exercises CLI timing. Use the [device authorization journey](relay-device-login.md)
for provider sign-in and pairing.
