# Check which processes can use the desktop host

On macOS with Finder running, build the fixture from the checkout so the host
reports its commit. The fixture uses a temporary home and a fake driver.

```sh
cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
  --bin desktop-driver-fixture -- --cfg test &&
python3 packages/desktop/tests/worker-drivers.py \
  "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture" \
  WorkerDrivers.test_refuses_a_peer_that_is_not_the_advertised_daemon \
  WorkerDrivers.test_daemon_advert_refuses_processes_outside_its_window \
  WorkerDrivers.test_refusal_reaches_a_caller_that_sends_after_the_host_closed \
  WorkerDrivers.test_sidecar_child_is_accepted_while_registered
```

Expect four passes and exit zero. The registered sidecar and the advertised
daemon can read status over the host socket. A different process, a missing
descriptor or a start time two minutes off gets `not_daemon`, even when it sends
its request after the host has already replied and closed.

Then run [the ended todo journey](desktop-end-todos.md) with the same binary
to check that an admitted daemon still cannot dispatch a revoked todo.
