# Desktop status read

`desktop.status` reports a desktop-control worker's state from the existing
records, and reads `stopped` after `desktop.stop`.

```bash
cd packages/web && bun run build && cd ../..
TMPDIR=/private/tmp bash .claude/skills/verify/desktop-status.sh /absolute/evidence/dir
```

The helper launches an isolated daemon, creates one session, seeds a doing,
approved todo with `named.desktopControl` bound to it (`desktop-takeover-seed.ts`),
starts a `sleep` process as the stand-in driver with its real process identity,
and listens on `data/desktop/control.sock` as a stand-in HyperNeo Desktop.

Pass means the script prints `desktop status journey: PASS`:

- `status-before.json` and `status-list.json` read `running` with the todo title;
- `stop.json` reads `stopped`, `status-after.json` reads `stopped`;
- `driver.txt` reports the stand-in exited with 143 (SIGTERM);
- `worker-dir.txt` lists the `stopped` latch.

The helpers need only bun, so the run fits a build host without node.

Not covered: a real Cua driver and the real HyperNeo Desktop control channel.

## Todo reader responsiveness

Run the same proof on the base and candidate with the shared isolated wrapper.

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-dir \
  .claude/skills/verify/desktop-todos-responsiveness.ts
```

The public `operation.invoke` RPC verifies that the desktop status list
includes an approved local task, a worker-specific lookup retains its finished
task title, and remotely assigned workers are excluded. The proof injects a
1.2-second blocking wait if the todo query reaches the main connection.
The baseline fails with main-thread reads and a delayed timer. The candidate
must report zero main-thread reads, the same three status replies, and timer
lag below one second. This reproduces the effect of a slow main-thread query
with synthetic data without relying on disk pressure.
