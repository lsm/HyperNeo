# Each GitHub polling request fails the same way it did before

Read `../SKILL.md`. An isolated daemon on an ephemeral port, a fresh database
and a fake `gh`. No real GitHub request or credential. From the worktree root:

```bash
RUN=$(mktemp -d /private/tmp/hyperneo-poll-outcomes-XXXXXX)
mkdir -p "$RUN/home"
env -i HOME="$RUN/home" PATH="$RUN/bin:$PATH" NODE_ENV=test \
  HYPERNEO_DATA_DIR="$RUN/data" LOG_LEVEL=error \
  bun .claude/skills/verify/github-poll-request-outcomes.ts "$RUN"
```

Five synthetic repositories each fail at one request: repo feed, check runs,
pull detail, reviews, reactions. Five real `space.github.pollOnce` RPCs run the
failures (500, empty 500, 403), a healthy pass and a secondary rate limit.
`evidence/outcomes.json` keeps every request and each repository's stored error.

For a refactor of the request code, run it on the base commit and on the branch:
the two `outcomes.json` files must be identical.
