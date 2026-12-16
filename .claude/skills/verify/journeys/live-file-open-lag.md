# Identify a blocked file open

Run the [live file text journey](live-file-text-read-a2.md) with a fresh
evidence directory. The isolated daemon pauses once for 1,350 ms inside
the native open call while serving a WebSocket preview.

Require an unchanged response and at least 1,000 ms of reported lag.
The longest synchronous phase must be `artifact:open` for at least 1,300 ms.
The phase name must contain no path. The injected delay demonstrates
attribution only and does not measure real storage latency.
