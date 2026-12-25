# GitHub settings on the Space settings page

Drive Space settings > Events in Chrome against a real daemon with Space on. A synthetic
`gh` answers every GitHub path, so no key or network is used. Build the web UI first, then
run from the worktree root with a fresh absolute evidence folder outside the checkout:

```bash
(cd packages/web && bun run build)
VERIFY_BROWSER=<chrome> NODE_PATH=<folder with playwright> \
  bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence \
  .claude/skills/verify/space-github-settings.ts
```

The proof adds a repository, turns polling on, polls, changes the login filter, turns the
Space and then the whole GitHub source off and on, and removes the repository. Each step is
read back from the daemon. `space-github-settings.json` must show `pass: true`, an empty
`failed`, 11 different `space.github.*` requests in `sent`, and a `sourceOff` that says the
capability is disabled. The page must work again after the source is turned back on without
a restart.

`watched.png` shows a partial poll: the stub answers the repository path with an array, so
no real git fetch can start. Saving or clearing a token, and installing or checking a
webhook on GitHub, are not covered.
