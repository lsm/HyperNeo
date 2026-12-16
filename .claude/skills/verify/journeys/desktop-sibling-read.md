# Read a covered browser window

Run a signed Desktop build with the pinned driver and an isolated test daemon
on a Mac configured for Locked Use. Repeat in Firefox and Safari.

1. Serve a delayed local page with a unique heading absent from its title and URL.
   Open two test windows in the same browser process on the same Space.
2. With the Mac locked and Locked Use active, lease the target through the
   worker. Start navigation and cover the target completely with the sibling
   before releasing the response. Confirm the PID, distinct IDs, stacking
   order and bounds with `list_windows`.
3. After the response finishes and the human idle interval passes, call
   `get_window_state` once through `desktop.call` for the leased ID.
   Request the screenshot and accessibility tree together.
4. Check that both show the new heading for that ID on this first read.
   Confirm all displays stayed covered throughout. Stop before input if
   either result is stale. A manual raise or a second read cannot pass.
