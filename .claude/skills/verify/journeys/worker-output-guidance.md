# Check the output guidance a new worker receives

Use the Verify isolation wrapper and a synthetic project folder. Start a
Codex Desktop worker through the daemon's work.start operation with the
sandbox off. Use a synthetic app-server with a model catalog and matching
model and effort on thread/start. Capture that request before any model
turn. Keep the receipt outside the disposable folders.

Compare developerInstructions with shell_environment_policy.set. The Build
output path must match HYPERNEO_BUILDS. The brief must direct Cargo targets,
Xcode derived data and disposable Bun installs into separate folders there.
Check that it directs TMPDIR to the listed Scratch folder even when the
shell inherits a different temporary directory. Evidence and backups must
stay outside both roots. No compilation or dependency install is needed
for the synthetic project. Check that the brief tells the worker to review
Git status before reporting completion, remove only disposable files it
created, preserve pre-existing work and keep the todo open if delivery is pending.

For Copilot Desktop, run the synthetic peer with a free loopback port.
Set TMPDIR to the assigned Scratch folder and EVIDENCE to a fresh absolute
directory outside both disposable roots.

```sh
NODE_PATH="$PWD/packages/daemon/node_modules" bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/copilot-desktop.ts 19386 worker-outputs
```

The first send_message must contain the original task and one runtime
section naming the build and scratch folders for the confirmed session.
