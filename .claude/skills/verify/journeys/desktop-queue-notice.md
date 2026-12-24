# Check a waiting worker’s reply

Use the embedded Mac host and disposable driver in `packages/desktop/tests/worker-drivers.py`.
Keep one worker active. Dispatch two more with all three todos live and
the normal deadline. Each first call should immediately return
`desktop_queued`, `occupied: 1` and no dispatch. Retry the last worker with
the fixture deadline. Check the same count, then end the first todo and
confirm FIFO handoff. Cancel and stop waiting retries in separate runs.
In `test_stop_keeps_the_window_until_the_running_input_ends`, queue the
second worker before racing its retry against Stop. Expect the first
input to finish before the second starts.

Use the isolated daemon and desktop socket setup from `clipboard-action-card.ts`.
Connect the human WebSocket as in `desktop-call.ts`. Set the synthetic
matter’s origin message and record the initial `neo.publication.read` page
for its Neo conversation.

1. Return `desktop_busy` and `window_busy` to the worker’s `list_windows`.
   Expect no new publication.
2. For each occupied count from one to four, bind a fresh approved todo.
   Return two concurrent `desktop_queued` refusals with that count and
   `dispatched: false`. Check both tool replies retain the count.
3. Read the conversation after each pair. Expect one new publication
   with the matter’s origin. The first reads “One worker is already using
   the desktop. Yours will wait a little.” The others start with “Two
   workers are”, “Three workers are” and “Four workers are”.
4. Close the socket, transport and isolated daemon. Report simulated counts
   separately from the number of slots admitted by the real host.
