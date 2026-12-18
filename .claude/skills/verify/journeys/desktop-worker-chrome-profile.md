# Open the account’s Chrome browser on macOS

Use the signed host fixture in [Desktop driver private channel](desktop-driver-private-channel.md)
with the pinned driver and installed Google Chrome. Keep the fixture and each
driver in separate disposable homes. Use the fixture’s in-memory admission
for Chrome and an isolated control socket. Stop for any permission prompt.
Never inspect browsing data, credentials, window titles or page contents.

1. On the baseline, record the host launch request with a recording driver.
   A bundle ID alone cannot identify the browser using the account’s data.
2. Determine the account home from the effective user record. Append
   `Library/Application Support/Google/Chrome`. Read only the destination of
   the `SingletonLock` symlink for process identity. Do not follow the link.
3. With that browser running, dispatch two approved Chrome `launch_app` calls
   from fresh workers. Each should return a different managed window on the
   same signed, interactive PID as the local lock. Confirm the original
   window IDs remain. Use the normal ended-todo sweep to close only the new
   windows as in [browser cleanup](desktop-browser-cleanup.md).
4. If Chrome is already closed, verify that a cold launch uses the normal
   user-data root under the account environment. Check that the returned PID
   owns the lock. Repeat the warm launch. Never quit a personal browser for
   this check or change profile, login or keychain settings.

Count visible SecurityAgent panels using WindowServer metadata. Check unified
logs during both launches for SecurityAgent confirmations and Chrome
missing-default-keychain errors (`-25307`). Expect zero of each. The original
browser should remain usable with its existing windows intact.
