# Choose Neo’s model from the drawer

Use the isolated [model menu setup](neo-model-sync-across-views.md) with Sonnet
as primary and Haiku as fallback. For the next reply use a streaming loopback
mock that calls `neo.publication.publish` with the requested model name, as
in the release candidate proof. Pair a fresh browser and open /neo.

1. Capture Settings before and after the change. Under AI providers, Neo’s model
   should match the Sonnet shown in chat.
2. Open the row. Check that the model list, thinking control and Manage models
   link fit inside the drawer. Choose Haiku, then press Escape. Only the menu
   should close. The drawer should now show Haiku.
3. Close Settings and focus the composer. Check that it shows Haiku. Send
   “Hello Neo” and check the mock receives it on Haiku and the reply names Haiku.
4. Reload at 390 px wide. Reopen Settings and check Haiku is still selected.
