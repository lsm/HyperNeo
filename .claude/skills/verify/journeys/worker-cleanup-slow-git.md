# A slow git start does not freeze the daemon while a worker's folder is checked

Checking what a worker left behind, and archiving its session, both read the
worker's checkout with `git` before anything may be removed.

```bash
bash .claude/skills/verify/proof-run.sh <new absolute evidence folder> \
  .claude/skills/verify/worker-cleanup-slow-git.ts
```

The helper boots an isolated test daemon with a synthetic repository and a worker
worktree that holds one unsaved file. It holds one `git` start for 1.35 s in
`work.folder.status` and one in `session.archive`, both sent over the real
WebSocket, and keeps asking `system.health`. End state: the check names the
unsaved file, the archive keeps the folder and says why, the file is still there,
and the event loop never stops for 250 ms. Exit status is non-zero on any miss.

On macOS and Linux, also exercise the production linked checkout cleanup
with a published ordinary checkout and another checkout with a Git submodule.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/worktree-submodule-check.ts
```

The ordinary checkout is reclaimed, the submodule checkout stays with its
submodule entry intact, and neither invokes the recursive submodule command.
Require exit status zero.
