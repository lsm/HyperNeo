# Check the drawer language and model settings destination

Use the isolated [sign-in](drawer-provider-sign-in.md) and
[model](drawer-neo-model.md) fixtures in English and Simplified Chinese.
Capture each state at 390 and 1280 pixels.

1. Start without a provider. Neo's model row should suggest adding a provider first.
2. Check Claude's rejected code, Copilot's device code and failure, and local
   ChatGPT sign-in. Instructions, actions and errors follow the drawer language.
3. On a non-loopback origin, check that ChatGPT names the computer running
   HyperNeo before opening the row. No sign-in action appears on its detail page.
4. Supply Sonnet with High thinking and a Haiku fallback. Open Neo's model.
   Check the title, scope, slider and current level in the active language.
5. Press Escape. The drawer stays open. Reopen the menu and follow Manage
   models in Settings. Check that Neo's settings are visible without dismissing
   a drawer or overlay.
