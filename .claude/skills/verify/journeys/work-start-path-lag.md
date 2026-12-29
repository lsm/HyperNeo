# Browse branches and start work while storage is slow

Run the isolated daemon with a synthetic Git repository and a model catalog entry
that needs no credentials. The proof holds one filesystem call for 1.2 seconds
during each request. It checks an unrelated daemon health request while the path
check is pending.

```bash
bash .claude/skills/verify/proof-run.sh <new absolute evidence folder> \
  .claude/skills/verify/work-start-path-lag.ts
```

- Branch browsing returns the repository and its current branch.
- Starting work with a missing project folder returns the existing refusal.
- Creating a session in a worktree checks out the tracked file and records the
  source repository in the worktree directory marker.

The proof prints three rows. Each must show one asynchronous call, zero
synchronous calls, and a health response within 250 ms. The database,
repository, checkout and fixture files belong to the isolated run.
