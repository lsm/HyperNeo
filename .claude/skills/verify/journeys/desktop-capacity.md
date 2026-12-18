# Fill the desktop slots

Build the [embedded Mac host](desktop-driver-private-channel.md). Run
`WorkerDrivers.test_another_data_directory_cannot_serve_desktop_calls` and
`WorkerDrivers.test_four_workers_share_one_guardian_and_the_fifth_waits`.
Expect one serving host, four active workers and two queued with occupancy
four. End the second todo. Retry the sixth before the fifth. Only the fifth
may dispatch, without a guardian exit. Repeat the [single-slot checks](desktop-queue.md).

For release proof use an isolated signed Desktop build, the pinned driver,
a test daemon and a Mac configured for Locked Use. Start with the limit unset.

1. Keep four approved todos live. Use a separate disposable Chrome window
   per worker. With the Mac locked, alternate reads and typing distinct
   markers. Check each marker in its own window, one unlock and continuous
   cover. Include the [covered sibling read](desktop-sibling-read.md) and
   [window ownership checks](desktop-window-leases.md).
2. Call twice from a fifth todo. Expect occupancy four, no input and
   [one notice](desktop-queue-notice.md) in its matter. End one active
   todo. Confirm the fifth joins on retry without a second unlock.
3. Have a person interrupt a handoff. Confirm relock before further input.
   Repeat with Stop and idle expiry. Check [tab cleanup](desktop-browser-cleanup.md)
   under cover and fully locked, preserving live and untracked tabs.
4. Restart with HYPERNEO_DESKTOP_MAX_WORKERS=1. The second worker should
   queue with occupancy one. Record signed evidence separately from fixtures.
