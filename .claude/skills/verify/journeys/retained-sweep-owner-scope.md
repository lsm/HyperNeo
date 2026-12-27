# Scope blocked bindings during retained checkout cleanup

Run with pinned Bun and a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/retained-sweep-owner-scope.ts
```

The isolated daemon sees two archived Codex workers with retained Git worktrees
and two blocked CLI bindings. The CLI status probe cannot identify a current
owner. Missing or conflicting transcript evidence and a worker record from
another adapter or machine each keep both worktrees.

Once the outside worker's transcript and local record agree, `verified.json`
must show one removal. The other binding's verified directory is inside the
remaining checkout through a symlinked path, so the checkout stays live. The
proof checks both Git registrations and the published branch.
