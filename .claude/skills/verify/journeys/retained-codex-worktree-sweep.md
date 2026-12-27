# Retained Codex worktree cleanup

Use the isolated proof wrapper with a PATH limited to pinned Bun and system
tools. Give each run a fresh evidence directory.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/sweep-evidence \
  .claude/skills/verify/desktop-worktree-ownership.ts
VERIFY_PROOF_PREFIX=pa- bash .claude/skills/verify/proof-run.sh /absolute/fresh/peer-evidence \
  .claude/skills/verify/paired-session-archive.ts --retained-codex
```

The sweep helper archives synthetic workers through RPC, then invokes the same
sweep used by the periodic job. Check `retainedRecheck` and `retainedPublished`
in `desktop-reopened-worker.json` for two removed Git registrations. A draft in
an ignored file, an open file descriptor, a commit that only survives in the
checkout's reflog, and a human Git lock each prevent removal. Once the draft and
open descriptor are gone, verified ignored runtime settings permit removal. The
recovered checkout uses the generated settings shape from before Cargo routing.
An injected Git refusal leaves the checkout locked until its next sweep.
Publishing the reflog commit also lets the next sweep reclaim its checkout.

The paired helper forwards archive to the daemon that owns the Codex worker.
Confirm in `archive.json` that the owner refuses the draft and reclaims the same
checkout when it is clean. Compare the two sweep replies to confirm that only
the owning daemon reclaims the other eligible checkout. The fixtures use local
Git remotes and disposable session records.
