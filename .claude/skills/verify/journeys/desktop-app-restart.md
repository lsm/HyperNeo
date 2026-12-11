# Desktop workers continue after a Claude Desktop restart

Use SKILL.md's isolated proof wrapper with a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/desktop-app-restart.ts verify
```

The helper seeds six synthetic Claude Desktop workers and starts the source CLI
daemon with a fake `claude`. While the daemon keeps running, it writes each
worker's last turn as the app would (`entrypoint: claude-desktop`) and fakes the
app's live processes with `sleep` and a registration file holding `startedAt`.
No model, provider or real Desktop state is used.

Observe `observed.json`:

- `work.status` reports `turnCutAt` for `gone` (no process holds the session),
  `restarted` (a process started after the turn's last line) and `held`.
- `same` (the process that ran the turn is still there), `interrupted` and
  `finished` report no cut.
- Only `gone`, whose todo is doing, gets one "cut off by a restart" message,
  also after three more refreshes. `held` gets nothing.

Pass `baseline` instead of `verify` on a checkout without app-restart cuts: no
worker reports a cut and none gets a message.

Not covered: delivery to a session a new Desktop process holds (the peer inbox),
the real app and a worker on a paired daemon.
