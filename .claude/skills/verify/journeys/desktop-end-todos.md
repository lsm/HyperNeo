# Stop a todo's desktop calls when it ends

Use macOS with Finder and the Dock running and Bun 1.5.0. The daemon's dispatch
function and its `desktop.endTodos` pipeline drive the embedded Desktop host with
one worker slot and a fake driver. Finder supplies the process and window identity
only. No GUI input is sent.

```sh
cargo rustc --locked --manifest-path packages/desktop/tests/driver-host/Cargo.toml \
    --bin desktop-driver-fixture -- --cfg test &&
  python3 .claude/skills/verify/desktop-end-todos.py \
    "${CARGO_TARGET_DIR:-packages/desktop/tests/driver-host/target}/debug/desktop-driver-fixture"
```

The host lists `endTodos`. Worker A holds the slot and worker B's press waits in
the host. The pipeline sees B's todo is no longer live and ends it in the host: the
waiting press is refused as `turn_stopped`, and so is a press sent with the live
list from before the end. Once the todo is live again, its press queues as before.
A press whose daemon connection closes while it waits leaves the queue, so worker C
takes the slot. The pipeline ends B's todo again and the host restarts: a press for
it with the old live list is still refused as `turn_stopped`.

Expect exit zero, `stopped=3`, the refusal after the restart and `driver_clicks=0`.

Run the same proof on `dev` from before this change: the host lists no `endTodos`
feature, so the script stops before the first press.
