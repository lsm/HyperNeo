# Check the desktop request loop

Run [desktop peers](desktop-peers.md) on macOS, including the ended todo
journey. Expect three peer cases to pass, three stopped calls and zero clicks.
Use the same isolated host fixture with its simulated driver for these checks.

```sh
python3 packages/desktop/tests/worker-drivers.py \
  "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture" \
  WorkerDrivers.test_control_recovers_after_transient_accept_failure \
  WorkerDrivers.test_a_closed_daemon_connection_stops_its_waiting_call \
  WorkerDrivers.test_turn_stop_cancels_queued_call_before_worker_slot_frees
```

Expect three passes and exit zero. A new connection succeeds after a listener
error. Closing a waiting dispatch or stopping its turn prevents the queued
action from reaching the driver when the slot opens.
