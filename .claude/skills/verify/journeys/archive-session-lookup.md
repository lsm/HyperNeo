# Desktop archive with a stalled session path

Use the isolated daemon wrapper on macOS or Linux with a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/desktop-worktree-ownership.ts --stalled-session
```

The fixture blocks realpath on the same open session symlink throughout a
sweep of two archived Codex checkouts. A separate pipe stall affects only
the first checkout root. Require a successful health RPC during the lookup,
one timeout in the kept report, one sibling removed and no remaining child
or pipe reader. Retargeting the same symlink into a checkout subdirectory must
still prevent removal. A direct reference must take priority over a separate symlink loop.
After removing that reference, the loop must keep the checkout and report `ELOOP`.
Once the fixture clears that reference, the next sweep must remove
the remaining checkout. Require exit code zero.

On macOS the fixture also rejects opening an unrelated ordinary directory
through realpath. Metadata checks may still inspect its ancestors for aliases.
The longest event loop gap must stay under one second.

The fixture also delays termination after the kill request. Require two sweeps
to finish with the checkout retained and exactly one lookup child started.
After the fixture confirms exit, subsequent sweeps must run their checks again.
