# The GitHub extension behaves the same after its repeats were merged

Read `../SKILL.md`. An isolated daemon on an ephemeral port, a fresh database, a
fake `security` keychain and a stubbed `api.github.com`. No real GitHub request
or credential. From the worktree root:

```bash
RUN=$(mktemp -d /private/tmp/hyperneo-github-repeats-XXXXXX)
mkdir -p "$RUN/home"
env -i HOME="$RUN/home" PATH="$RUN/bin:$PATH" NODE_ENV=test \
  HYPERNEO_DATA_DIR="$RUN/data" LOG_LEVEL=error \
  bun .claude/skills/verify/github-extension-repeats.ts "$RUN"
```

Real `space.github.*` RPCs set a token, poll a repository holding stale cursor
marks, a closed pull request and a moved head, read health, create and update a
repository webhook, unwatch, rotate the token during validation and hit a
secondary rate limit.

For a refactor, run it on the base commit and on the branch: the two
`evidence/outcomes.json` files must be identical.
