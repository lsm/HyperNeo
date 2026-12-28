# Codex session naming on slow storage

Run the isolated proof with pinned Bun and a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/codex-session-name-responsiveness.ts
```

The fixture starts a worker over the daemon's WebSocket RPC and delays the
project symlink lookup in session naming by 1,600 ms. Require one delayed lookup,
zero synchronous path resolutions, zero event loop blocks of one second or
longer and a `system.health` reply before the lookup returns. The app-server
must see the expected canonical lock file held when naming the thread, and the
start receipt must return that thread name. Check the timing JSON and wrapper
exit status.

The daemon and operations are real. The project and app-server are synthetic.
Run the independent-process lock check in [Codex session titles](codex-session-title.md)
to verify that shared state still serializes name selection.
