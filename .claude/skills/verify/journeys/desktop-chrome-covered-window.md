# Keep a covered Chrome window rendering

A worker reads a managed Chrome window that other apps may cover. Chrome
treats a covered window as occluded: it stops painting the page and hides the
web view, so the window's accessibility tree loses its `AXWebArea` and the
screenshot shows a blank content area under a live toolbar. Desktop's cold
Chrome launch passes `--disable-backgrounding-occluded-windows`, and Chrome
keeps that switch across its own update restarts.

Never quit a personal browser for this check. Use throwaway profiles in the
run's scratch folder and close only the processes you start.

1. Start Chrome with a fresh `--user-data-dir`, a DevTools port, a small
   window and a `data:` page. Read `document.visibilityState` over DevTools.
   Expect `visible`.
2. Start a second Chrome with another fresh profile and a larger window that
   fully covers the first. After five seconds, read the first page again.
   Without the switch, expect `hidden`. That is the blank-page failure.
3. Repeat with `--disable-backgrounding-occluded-windows` on the first
   Chrome. Expect `visible` while covered and after the cover closes.
4. On a Mac where Chrome is not running, let a worker cold-launch Chrome,
   cover its window with another app and call `get_window_state`. Expect the
   page's `AXWebArea` and its controls in the tree. A Chrome that the user
   started without the switch keeps the old behaviour until it is next
   launched through Desktop.
