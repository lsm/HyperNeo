# Desktop delivery mode

The model cannot choose foreground input. The desktop catalog has no
`delivery_mode`, so a call that sends one gets `invalid_arguments` before
dispatch:

```bash
cd packages/daemon && bunx vitest run tests/unit/1-core/desktop/mcp-proxy.test.ts
```

The host sends every pointer and keyboard action with
`delivery_mode:"background"`. It retries once in the foreground only when the
driver refused (`effect: refused`, nothing sent) with a foreground escalation
and the Mac has had no keyboard or mouse input for 5 seconds. A
`suspected_noop` or `unverifiable` result is never retried. Its foreground
advice becomes "You may have missed: check the screenshot, or click by
element_token." A refusal while the person is at the Mac says the action stays
in the background.

Fake driver, no GUI input (also runs in CI). Build the fixture as in
`desktop-driver-private-channel.md`, then:

```bash
cargo test --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml delivery
python3 packages/desktop/tests/worker-drivers.py \
  packages/desktop/tests/driver-host/target/debug/desktop-driver-fixture \
  WorkerDrivers.test_host_chooses_the_delivery_mode \
  WorkerDrivers.test_foreground_calls_on_different_apps_take_turns
```

Pass prints `delivery=host_chosen missed_hint=reworded
foreground=only_refused_while_away` and `foreground=serialized`, then `OK`.
The fixture stands in for idle time with `fixture_away`. The release host reads
the HID idle time instead.
