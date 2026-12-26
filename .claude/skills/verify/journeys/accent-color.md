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

## Disabled primary action

Serve a fixture using the built web stylesheet and the real ConfirmModal through
the isolated daemon's static route. Set confirmButtonVariant to primary and have
onConfirm set isLoading to true without submitting an operation. For every color
and appearance, click Confirm, wait for Processing and let transitions finish.
Check the background with the pointer over the button and again after moving it
away. This Playwright assertion fails at 255 when the palette masks the disabled
utility. The enabled background should still have alpha 255.

```js
const button = page.getByRole('button', { name: 'Processing...' });
const alpha = await button.evaluate((element) => {
  const ctx = document.createElement('canvas').getContext('2d');
  ctx.fillStyle = getComputedStyle(element).backgroundColor;
  ctx.fillRect(0, 0, 1, 1);
  return ctx.getImageData(0, 0, 1, 1).data[3];
});
assert.ok(Math.abs(alpha - 128) <= 1);
```
