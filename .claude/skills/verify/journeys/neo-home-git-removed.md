# Neo no longer manages its folder with Git

Prove the daemon offers no home operations and leaves an existing Git folder
alone. From the repository root, with a fresh absolute evidence directory:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/neo-home-git-removed.ts
```

The helper owns a daemon, data directory and HOME with no provider credentials.
It turns the Neo folder into a repository with one commit, an edited file and an
untracked file before startup. It then opens Neo, calls `neo.home.init`,
`neo.home.read`, `neo.home.save` and `neo.home.github`, and restarts.

Require exit 0 and `neo-home-git-removed.json` with `verified=true`: all four
calls are unknown operations, and every byte of the folder, `.git` included, is
unchanged after the restart.
