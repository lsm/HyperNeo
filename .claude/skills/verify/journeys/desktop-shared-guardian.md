# Check the shared guardian

Use the isolated Mac host in `packages/desktop/tests/worker-drivers.py` with
its disposable driver and guardian. Keep the real desktop unlocked.

1. Run `test_shared_guardian_handoff`.
   The listing sent during startup must reach the driver after unlock.
   Check that the two fixture slots alternate without overlap and that
   ending one todo keeps the same guardian for the other. Reject a
   stale todo. On human input, the host must close its pipe and refuse another listing before the guardian exits.
2. Run `test_turn_stop_releases_starting_guardian` and
   `test_turn_stop_releases_owned_guardian_and_allows_next_turn`.
   Both stops must confirm exit. Run
   `test_a_finished_workers_locked_use_passes_to_the_next_worker` to
   check that an ended todo gives up the last place.
3. Run the guardian release and cover checks with simulated displays.
   Check that the ending notice precedes relock and cover stays opaque
   until the lock takes effect.

On an isolated signed Mac with multiple slots enabled, alternate reads
in two disposable browser windows. Expect one unlock and continuous
cover. End one todo and continue with the other. Stop a participant and
verify relock before any further input. Repeat with human input, then
leave the session idle for two minutes. Report signed evidence separately
from the fixture host and gatekeeper checks.
