# Codex archive keeps protected worktrees

Put the pinned Bun 1.5.0 on PATH and use the isolated daemon setup in [SKILL.md](../SKILL.md).
Set `TMPDIR` to your scratch folder and pass a fresh absolute evidence directory.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/desktop-worktree-ownership.ts
```

The helper invokes `neo.session.archive` over the daemon's RPC with a synthetic
Codex peer and linked checkouts from a local test repository. The peer checks
that each retention case is locked when it receives `thread/archive`. After the
receipt, the helper models deferred native cleanup with Git's real single-force
worktree removal and records the exit code in `desktop-reopened-worker.json`.

The dirty checkout retains its index state, tracked edits and untracked draft.
The clean unpublished checkout retains its detached commit. A manually locked
checkout retains the original lock. All three cleanup attempts must fail because
of the lock. The same run must still reclaim the two eligible published Desktop
worktrees and log the directory and reason for each removal.

The helper also checks archive refusals. A late human-input refusal sends no
native archive request. That refusal and both explicit native rejections leave
the checkout unlocked if the attempt added the lock. A manual lock survives a
refusal. A lost reply keeps protection because Codex may have archived the
thread. A related review's refusal keeps protection for the worker after its
own archive succeeded.

Moving the source repository leaves its linked checkout and draft in place.
The thread still archives, as does a thread in a plain folder. A linked
checkout whose lock cannot be verified refuses the archive before sending
`thread/archive`.

The fixture exercises Git and the daemon using disposable data. Its synthetic
peer models the native cleanup request. No desktop app, agent process, provider
credentials or real worktree participates.
