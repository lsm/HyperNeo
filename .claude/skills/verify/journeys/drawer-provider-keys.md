# Check provider keys in Neo’s drawer

Build the current web bundle. Launch the isolated daemon and pair two browser
tabs using the same disposable browser context. Intercept provider requests
inside the test daemon as in [key discovery](provider-key-check.md). Use only
synthetic input in the browser. Keep socket evidence to method names and counts.

1. Open Settings in both tabs. With no providers, expect **AI providers → Add one**.
   Open the row in the first tab. Count nine key choices. Open Kimi and select
   Global. Go back and open OpenRouter.
2. Answer the key probe with HTTP 401. Press **Save and check** and expect a
   refusal with the form still editable. Return a successful key response for
   a synthetic input with the provider’s expected prefix. Expect **Ready** above
   the remaining choices and the provider name in the second tab without reloading.
3. Replace the key with a candidate that gets HTTP 500. Expect a check failure.
   Stall another replacement and close the browser socket after the request goes
   out. Expect a reconnect message, then a blank field. Count one create per
   add attempt and one update per replacement across both sockets.
4. Cancel removal and check that the provider remains. Confirm removal and
   expect **Add one** in both tabs.
5. Serve the same bundle at a plain network origin with a synthetic non-loopback
   WebSocket replaying the empty provider list. Open OpenRouter. Expect HTTPS,
   relay and localhost guidance, zero password inputs and zero credential writes.

Capture the settings row, list, region, refusal and plain-network warning.

For slow saves, delay delivery of each accepted create and update reply by
11 seconds in the browser. Both saves should return to the list with **Ready**.
Count exactly two checked requests. Keep the daemon probe timeout unchanged.

For a stale Kimi replacement, open an existing China account, select Global
and hold back `providers.changed` in that tab. Change the model selection in
the other tab. Submit the replacement in the first. Expect a settings change
warning and verify that the provider still has China and the new model.
Close and reopen Settings. Select Global and submit again. Expect Global
with the same model.
