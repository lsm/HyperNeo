# Desktop host transport

Run [the ended todo journey](desktop-end-todos.md) on macOS. It uses the daemon
to read the host build, dispatch a call and revoke a waiting todo. Expect three
stopped calls and zero clicks. The signed macOS driver still uses its inherited
socket. A socket failure must never retry through standard input.

In the desktop driver fixture CI job, check that
`peer_tests::private_worker_stdio_checks_version_and_round_trips` passes.
Its supervised child reads the initialization on stdin and replies on stdout.
The host must reject a different version before a tool call, accept 0.77.0,
return the window-list reply and reap the child. This exercises the worker
protocol only. Platform authorization and real desktop input need separate proof.

For a real handshake on macOS, use the standalone driver built from the SDK
revision in the desktop Cargo manifest. The signed app's driver requires its
signed parent and cannot serve this fixture. Set `DRIVER` to the standalone
binary's absolute path and `CARGO_TARGET_DIR` to a build directory.

```sh
cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
  --example stdio -- --cfg test -C link-arg=-Wl,-rpath,/usr/lib/swift &&
  env -i PATH=/usr/bin:/bin NODE_ENV=test "$CARGO_TARGET_DIR/debug/examples/stdio" "$DRIVER"
```

Expect `driver=0.77.0 shutdown=true` and exit zero. The fixture uses a fresh
home, asks for metadata, then shuts down without reading or controlling a window.
