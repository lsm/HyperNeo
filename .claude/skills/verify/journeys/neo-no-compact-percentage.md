# Neo has no auto-compact percentage

Neo compacts at its hard limit ([hard limit journey](neo-hard-limit.md)), so it
keeps no percentage. Settings shows no auto-compact percentage for Neo or fast
replies. Each Neo model has two token limits instead: the helper refuses a hard
limit below the turn-end one, saves 200K and 400K, and finds both after reload. `neo.preferences.set` drops an `autoCompactPercent` it is sent, and
`neo.front.model.set` refuses one. Saving a preference no longer writes a
percentage into the Neo session, so clone and nightly sessions copied from it
and fast-reply sessions run at their model's ordinary default.

Build the web UI with `bun run --cwd packages/web build`, then run the
[Settings journey](neo-coordinator-models-in-web-settings.md) helper:

```bash
NODE_PATH=<directory-containing-playwright> \
  bash .claude/skills/verify/neo-model-settings.sh "$RUN" 9381 9382
```

Use a fresh absolute run directory and free ports other than 8399. After the
first model pick, the helper requires no `auto-compact` label on the page and
sends `neo.preferences.set` with 70%. The reply and `neo.snapshot` must hold no
`autoCompactPercent`. Desktop and mobile reloads also find no control.

Read `evidence/neo-model-settings.json` for `noPercentControls` and
`percentNotSaved`, and the desktop and mobile PNGs. A session already holding a
stored percentage from before this change keeps it until the human clears it.

For an exact-head run from a clean worktree, which also records the repository
checks, web and focused daemon suites and the build:

```bash
bash .claude/skills/verify/neo-model-page-check.sh /private/tmp/hn-neo-model-final-UNIQUE
```
