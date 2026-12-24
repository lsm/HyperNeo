# A slow git start does not freeze the daemon while a new worker is briefed

When a todo moves to a new worker, the daemon reads the old worker's checkout with
`git` and puts its branch, uncommitted files and unpushed commits in the brief.

```bash
bash .claude/skills/verify/proof-run.sh <new absolute evidence folder> \
  .claude/skills/verify/worker-brief-slow-git.ts
```

The helper boots an isolated test daemon and a synthetic checkout with 2,000
unfinished files, one renamed file and one unpushed commit. It holds the
`git status` start for 1.35 s, builds the brief inside that daemon with the
function a todo start uses, and keeps asking `system.health` over the real
WebSocket. End state: the brief names all of that work and the pull request, and
the event loop never stops for 250 ms. Exit status is non-zero on any miss. It
starts no worker and uses a stand-in `gh`.
