# Read a page under the Locked Use cover

Locked Use hides the Mac behind a window over every display. macOS tells apps
under an opaque window that they are hidden. Chrome then stops drawing, so a
worker sees a working toolbar over a blank page with no `AXWebArea`. The cover
paints solid pixels but is not declared opaque, so apps keep drawing.

```bash
bash packages/desktop/locked-use/check-visible.sh
```

This puts the guardian's real cover over a small real window for a few seconds
on an unlocked screen. Pass prints
`page visible before=1 under_opaque=0 under_cover=1 cover_solid=1`. If
`under_opaque` is 1, this Mac cannot measure the cover and the result says nothing.

Live check, on a Mac set up for Locked Use with a signed build: leave Chrome
open, lock the screen and have a worker open a page in Chrome and call
`get_window_state`. The reply must hold the page's `AXWebArea`, the screenshot
must show the page, and the displays must show only the cover.
