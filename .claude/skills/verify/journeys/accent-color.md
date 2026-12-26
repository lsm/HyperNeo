# Accent Color on web and desktop

Build and launch the isolated web UI per SKILL.md. Pair a fresh browser, then
open Preferences and Neo in separate tabs on the same origin. Use an open
choice with a recommended answer and a confirmation card. Type a draft without
sending it.

1. Check that Accent Color starts on Black & white. Choose Apricot, Peacock
   Teal, Iris Purple and Plum Red in turn. Check the other tab before reloading.
2. In light and dark, compare Send, the confirmation button, Waiting on you and
   Recommended. For the three new colors, check that the page, message bubbles,
   topics, provider icons and links stay grey. Apricot keeps its warm surfaces.
3. Reload after each change and check the selection. Switch back to Black &
   white from the Neo settings drawer and check Preferences follows immediately.
   Check the same shared UI in a desktop window when available.

## Focused composer

At 1280px and 390px touch, open both Neo and an ordinary session. For each
color in light and dark, click or tap the composer and type a draft. Wait for
the transition to finish and capture the focused composer. In the paired
Playwright page, check the actual focused textarea and its frame.

```js
const receipt = await page.locator('textarea:focus').evaluate((input) => {
  const frame = getComputedStyle(input.parentElement);
  return [frame.borderColor, frame.outlineStyle, getComputedStyle(input).outlineStyle];
});
if (color !== 'apricot') {
  assert.match(receipt[0], /^(transparent|rgba\(0, 0, 0, 0\))$/);
  assert.deepEqual(receipt.slice(1), ['none', 'none']);
}
```

Before the change the session frame retains its strong line in all 16
non-Apricot cases. Check that Apricot keeps its session border and that the
line returns on blur for the other colors. Leave the draft unsent.
