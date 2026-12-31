# Check window leases and Chrome cleanup

Use the embedded Mac host and disposable driver in `packages/desktop/tests/worker-drivers.py`.
Use only the named test pasteboard. The fixture supplies Chrome events and
window names while macOS verifies the process and native window ID.

1. Run `test_pid_only_input_never_reaches_the_driver`. Expect eight refusals
   and zero driver starts. Try a window owned by a different app too.
2. Run `test_open_tab_leases_the_created_window_until_todo_end`. Check the
   creation time, process instance and tab ID. The first sweep must keep a
   recently dispatched todo and the next must close its recorded tab once.
3. Run `test_cleanup_defers_during_background_input`. Check zero closes
   during input and while the settled lease remains. Stop the holder and
   check one close. Run `test_close_ended_closes_only_recorded_tabs_of_ended_todos`
   to check live, ambiguous, moved, denied and redispatched records.

On an isolated signed Mac with two admitted slots, open two disposable
Chrome windows. Pause the first worker for 35 seconds. From the second,
list by PID, check clipboard status and type into its own window. A read of the
first window must succeed. A click there must return `window_busy` with zero
input. Leave an untracked
tab in that window. End the first todo and check only its recorded tab
closes. Report this separately from fixture evidence. Single-slot hosts
queue the second worker before it can contend for a lease.
