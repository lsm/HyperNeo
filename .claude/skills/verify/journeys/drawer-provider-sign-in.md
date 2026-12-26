# Provider sign-in in Neo’s drawer

Build the current web bundle and pair a browser with an isolated test daemon.
Use synthetic provider flows in the daemon registry. Keep the real login,
callback, provider writes and change events. Never open an external login page.

1. Open Settings → AI providers → Claude. Check that both sign-in and key entry
   are available. Start sign-in, paste a synthetic code and press Finish. Refuse
   the first callback, then accept a replacement through the persistence hook.
   Expect Claude to show Ready in the list.
2. Open GitHub Copilot and start sign-in. Return a device code and verification
   URI. Check that the code and copy button survive the provider creation event.
   Cancel and return to the list.
3. On loopback, open ChatGPT and start sign-in. Expect an Open sign-in page
   button and no code field.
4. Replay the initial list over a synthetic remote HTTPS and WebSocket origin.
   Open ChatGPT. Expect guidance to use the computer running HyperNeo, no
   sign-in button and zero login calls.
5. Start with disabled Copilot and ChatGPT records. Cancel each sign-in and
   check that both stay Off. Complete each synthetic sign-in. Expect one
   enable update per original record, no creates and two Ready rows.
6. In English and Simplified Chinese, return a failed GitHub device flow.
   Expect the provider name and localized retry text in the alert. Check that
   the sign-in button is available again.

Capture the list, both code screens and both ChatGPT screens.
