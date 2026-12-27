# Show Neo’s model in a fresh browser

Build the web bundle and run the [isolated drawer setup](drawer-provider-keys.md).
Use the loopback Claude mock and a synthetic key. Leave Neo’s model and
fallbacks unset and send no messages during setup.

1. On a fresh daemon, open Neo without any providers. Open Settings and check
   Neo’s model says **Add a provider first**. Connect Claude and close the browser.
2. Pair fresh browser contexts at 390 and 1280 px. Open Settings in each and
   capture the drawer. Check that **AI providers** shows Claude and **Neo’s
   model** shows Sonnet before opening the picker or sending a message.
3. Repeat from a fresh daemon with Claude connected before opening Neo. Check
   the same row in both widths. Check `neo.snapshot` still has no saved model.
4. Open the picker and check Sonnet appears once. Choose Haiku. The other
   open drawer should update without a reload. Open another freshly paired
   browser and check it also shows Haiku.
