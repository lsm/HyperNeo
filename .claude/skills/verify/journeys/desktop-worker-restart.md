# Desktop workers continue after a daemon restart

Use SKILL.md's isolated proof wrapper with a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/desktop-worker-restart.ts verify
```

The helper seeds nine synthetic Claude Desktop workers, then runs the source
CLI daemon in its own process group with a fake `claude`. It starts their turns
through `work.send`, stops the daemon with SIGTERM and kills what is left of its
process group, as a service manager does. It then restarts the daemon on the
same database. One worker's killed command reports just after the new daemon
starts, and one worker had ended its turn to wait for a background command. No model, provider or real Desktop state is used.

Observe `observed.json`:

- Eight running turns share the daemon's process group, so the restart ends them.
- After the restart `work.status` says done with `turnCutAt`, and `cut`, `late`
  and `background`, whose todos are still doing, each get one message.
- The worker that finished its turn, the ones whose todo is paused, waiting,
  done or removed, and the one without a todo get nothing.
- Two more restarts add no message. A new turn cut off by another restart gets
  one more.

Pass `baseline` instead of `verify` on a checkout that only continues plain cut
turns: `late` and `background` get nothing after three refreshes.

Not covered: the real service manager, the installed Claude CLI and a worker on
a paired daemon. The todo runner tests cover the paired send.
