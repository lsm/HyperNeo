# PR file ownership during capture

Run the [PR file attachment journey](coding-pr-file.md) in an isolated daemon.
The MCP request for a todo runs with 20,000 synthetic matters. A first direct
todo or matter lookup on the main connection incurs a modeled 350 ms delay.

Compare the printed direct read count, timer delay and capture duration before
and after the change. Require exit code 0, zero direct reads, a timer delay
under 250 ms and the full document on the question. Changing ownership during
capture must refuse publication and leave the artifact count unchanged.
