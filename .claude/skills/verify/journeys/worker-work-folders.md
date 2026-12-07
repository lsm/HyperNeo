# Archive preserves unchecked worker files

Use the shared metadata-only isolated-daemon setup in SKILL.md. No model,
provider credentials or fixed mock ports are needed. The helper starts an
ephemeral non-8399 daemon, makes a synthetic Git repo with linked session
worktrees, plants synthetic `builds`, `scratch`, `gh-config` and `evidence`
folders for each, then archives and deletes sessions through real RPC.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/worker-work-folders.ts
```

Observe `worker-work-folders.json`:

- `archive`: a published legacy checkout and its nonempty work folders remain.
  A sibling worker's files remain byte-for-byte intact.
- `delete`: the legacy checkout retains its local draft and Git branch. Its
  builds, scratch, GitHub configuration and evidence contents remain intact.
- `inPlace`: archive preserves the nonempty scratch and the other work folders.
- `missing`: archive removes the empty builds folder while retaining the
  nonempty scratch, GitHub configuration and evidence folders.
