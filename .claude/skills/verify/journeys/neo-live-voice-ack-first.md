# Neo acknowledges a live voice message before working

Run from the worktree with pinned Bun and a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/new/evidence \
  .claude/skills/verify/neo-listening-delivery.ts verify
```

The isolated daemon sends a `live_voice` message to a listening Neo session
through the native SDK. Require the model input to ask for one short linked
acknowledgment before any other tool call, and a message sent without listening
to carry no such request. `proof.log` prints `Verified: live voice input asks
for the acknowledgment first`. The model is a scripted loopback endpoint, so
this does not prove that a real model follows the instruction.
