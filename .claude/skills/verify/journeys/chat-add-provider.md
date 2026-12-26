# Add a provider from a waiting message

Build the web bundle and use the isolated [provider notice](neo-provider-notice.md)
setup with no providers. Use the streaming loopback model from the release
candidate proof to publish one answer to the browser's request ID. Intercept
key checks as in [provider key entry](drawer-provider-keys.md).

1. Pair a browser, open Neo and send one message. Without reloading, expect
   “Neo needs an AI provider” and **Add** above the composer. Capture the chat.
2. Press **Add**. Expect the AI providers list immediately. Open another paired
   tab while the message waits and check that it shows the same notice.
3. Submit a refused key. Expect a refusal, no saved provider and a waiting
   message. Save an accepted synthetic key. Capture the Ready row.
4. Close the drawer. Check that both tabs lost the notice without reloading.
   Count one copy of the message and one answer. Open Settings normally and
   check that both AI providers and Neo’s model are visible.
5. Repeat with the desktop host flag set before page load. Follow the
   [model picker](drawer-neo-model.md) and [sign-in](drawer-provider-sign-in.md)
   journeys on fresh fixtures.
