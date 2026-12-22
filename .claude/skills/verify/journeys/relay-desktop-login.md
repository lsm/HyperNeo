# Sign in to Relay from desktop settings

Use the Verify skill with a fresh daemon and a web build from the checkout.
Build outside the checkout and serve it through the isolated daemon or a
preview that uses its request guard and WebSocket authentication. Start with
no Relay account or token file. Set `HYPERNEO_RELAY_ORIGIN` and
`HYPERNEO_RELAY_CLIENT_ID` for a loopback Relay Core whose registered client
callback is `/callback`.

1. Open Settings → Connections & Services → Remote Daemons. Expect
   “Not signed in.” Choose Sign in and check that Core serves the provider
   selection page in a new window. Close it. Expect “Not signed in,” a
   reason, and Retry. Retry should open a fresh authorization request. No
   account file should exist after closing either window.
2. In Devices, start phone pairing while signed out. Verify that the
   address and manual code are still available.
3. Open the settings page from another host or through a local reverse
   proxy that sets forwarding headers. Expect `hyperneo remote login`
   guidance and no browser sign-in button. A direct start request on that
   WebSocket should be refused.
4. With a configured identity provider, complete sign-in and verify the
   app shows “Relay: connected” only after the Relay socket is ready.
   Confirm the isolated account file has mode 0600. An invalid state must
   fail without exchanging the code or writing the account.
5. Drop the Relay link. Expect “Relay: offline, retrying” and a last error.
   Restore the link and verify the app returns to “Relay: connected.”
6. Start with a saved endpoint key and no account. Have Relay refuse the
   socket handshake before sign-in. Sign in and verify a new socket reaches
   “Relay: connected” without restarting the daemon.
7. Cancel while endpoint registration is pending, then let the abandoned
   request finish. Verify that only a fresh Retry can save credentials and
   start the Relay connection. Once the credential commit starts, let it
   finish before allowing another attempt.
8. Open the sign-in window, then close it and reload Settings. Retry must
   open a fresh authorization page immediately, without the old callback
   being able to save credentials.
9. Configure a Relay account token file that is missing. Verify desktop
   sign-in explains the override and cannot open an authorization page or
   create a saved account.

Without a configured provider, use Core to check authorization page
compatibility and window-close recovery. A separate loopback protocol fixture
may explicitly refuse a code exchange and then return a disposable Bearer
token on a fresh attempt. Validate the verifier and redirect against the
authorization request, require the token for endpoint registration, and
complete a socket handshake. Record fixture results separately from provider
sign-in.

Also complete a callback from an authorization page with
`Cross-Origin-Opener-Policy: same-origin`. The browser may detach that window
from Settings, so the callback must still be accepted until the user retries
or the attempt expires.

Save screenshots for failure, remote guidance, connected and retrying
states. Record authorization, exchange, registration and handshake counts
and exit statuses. Keep callback query strings, tokens and pairing codes out
of logs and shared evidence.
