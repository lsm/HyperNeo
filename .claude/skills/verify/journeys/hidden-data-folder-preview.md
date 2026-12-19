# Preview worker output in the HyperNeo data folder

Run from the worktree with Bun 1.5.0 and a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/hidden-data-folder-preview.ts
```

The test daemon's data folder sits in a hidden home folder, as on a real host.
A worker message names files through `file.reference.read` over the RPC door.
Files in `worktrees`, `work/builds`, `work/scratch` and `work/evidence` must read.
GitHub config, env files, `.git` contents, the data folder root and other hidden
home folders must stay `forbidden`. Without the fix the scratch screenshot is refused.
