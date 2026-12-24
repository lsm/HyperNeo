# Sign in to Relay from desktop settings

## Scripted run

Build web for the checkout, then run with Bun 1.5.0 and Playwright:

```sh
VERIFY_BUN_DIR=<bun-1.5.0-dir> NODE_PATH=<playwright-modules> VERIFY_BROWSER=<chromium> \
  bash .claude/skills/verify/with-run.sh \
  node .claude/skills/verify/remote-access-web.mjs <port> <evidence-dir>
```

It serves a loopback HTTPS stand-in for sign-in and registration. It checks
the Off state, one Turn on button, a new tab in a browser, no window and one
system-browser open under a simulated desktop bridge, Off after a sign-in that
fails at registration and a daemon restart, On after the callback
and after a reload, and the other-computer page over an HTTPS proxy, both
idle and while a sign-in is running on this computer. The
stand-in issues no certificate, so On reports that it is reconnecting.

## Full journey

Use the Verify skill with a fresh daemon and a web build from the checkout.
Build outside the checkout and serve it through the isolated daemon or a
preview that uses its request guard and WebSocket authentication. Start with
no Relay account or token file. Set `HYPERNEO_RELAY_ORIGIN` and
`HYPERNEO_RELAY_CLIENT_ID` for a loopback Relay Core whose registered client
callback is `/callback`.

1. Open Settings → Devices → Remote access. Expect “Off.” Choose Turn on
   and check that Core serves the provider selection page in a new tab, or in
   the system browser from the desktop app. Close it. Expect “Off,” “Finish
   signing in in your browser,” and Turn on. Turn on should open a fresh
   authorization request. No account file should exist after closing either.
2. In Devices, start phone pairing while signed out. Verify that the
   address and manual code are still available.
3. Open the settings page from another host or through a local reverse
   proxy that sets forwarding headers. Expect the state, “Turn it on in
   HyperNeo on the computer it runs on,” and no button. A direct start request on that
   WebSocket should be refused.
4. With a configured identity provider, complete sign-in and verify the
   app shows “On” with no note only after the Relay socket is ready.
   Confirm the isolated account file has mode 0600. An invalid state must
   fail without exchanging the code or writing the account.
5. Drop the Relay link. Expect “On,” “Reconnecting…” and a last error.
   Restore the link and verify the note clears.
6. Start with a saved endpoint key and no account. Have Relay refuse the
   socket handshake before sign-in. Sign in and verify a new socket connects
   without restarting the daemon.
7. Choose Turn on again while endpoint registration is pending, then let the abandoned
   request finish. Verify that only the fresh attempt can save credentials and
   start the Relay connection. Once the credential commit starts, let it
   finish before allowing another attempt.
8. Open the sign-in page, then close it and reload Settings. Turn on must
   open a fresh authorization page immediately, without the old callback
   being able to save credentials.
9. Make endpoint registration fail, then restart the daemon while the relay
   still cannot issue a certificate. Expect “Off” and Turn on: an endpoint key
   alone is not a sign-in.
10. Configure a Relay account token file that is missing. Verify desktop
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
`Cross-Origin-Opener-Policy: same-origin`. The browser may detach that tab
from Settings, so the callback must still be accepted until the user tries
again or the attempt expires.

Save screenshots for failure, remote guidance, connected and retrying
states. Record authorization, exchange, registration and handshake counts
and exit statuses. Keep callback query strings, tokens and pairing codes out
of logs and shared evidence.
