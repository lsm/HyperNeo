# Check responsiveness during a slow file open

Run the [live file text journey](live-file-text-read-a2.md) using a fresh
evidence directory. The proof seeds 20,000 archived sessions and injects
one 1,350 ms pause inside the native open call. The delay applies on
either the daemon thread or the file worker.

Require an unchanged WebSocket preview response, at least 1,300 ms elapsed,
and no event-loop lag report of 1,000 ms or more. The reported zero means
no such report was recorded. Check the final safety and cleanup assertions.
