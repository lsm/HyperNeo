# Check descriptor metadata during file previews

Run the [live file text journey](live-file-text-read-a2.md) with a fresh
evidence directory. The fixture seeds 20,000 archived sessions and opens
the same Markdown file twice through the WebSocket. The second request adds
100 ms to each synchronous descriptor stat on that file.

Record both durations and require identical responses and zero synchronous
stats. The delay models a blocking call only. It does not measure storage
latency. Confirm stale versions and revoked access still fail.
