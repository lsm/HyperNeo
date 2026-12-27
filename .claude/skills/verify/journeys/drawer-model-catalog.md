# Choose a model before configuring fallbacks

Use the isolated [waiting message](chat-add-provider.md) setup. Add Claude
through the notice with a synthetic key and a mocked key check. Leave Neo’s
model and fallbacks unset.

1. Open Settings → Neo’s model in independently paired browsers at 390 and
   1280 px. Capture both widths in English and Simplified Chinese.
2. Check Sonnet appears once as the default. Compare the remaining choices
   with the usable models in the full Neo picker. Expect Haiku even without
   a fallback. Leave full settings unchanged.
3. Choose Haiku in one drawer. Check the other open drawer updates without
   a reload and `neo.snapshot` reports Haiku as the saved preference.
4. After the current reply finishes, send a new message. Check the loopback
   model request for that message uses Haiku.
