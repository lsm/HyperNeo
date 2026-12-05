# Shared thinking policy build

From the repository root with the locked dependencies and pinned Bun, run:

```sh
bash .claude/skills/verify/thinking-levels.sh
```

The runner loads the shared package's public `./thinking` export. Require exit
0 and seven observations. A saved `THINK32K` decodes to `xhigh` and 31999 tokens.
The Chat target fits that budget to `high` and Responses keeps `xhigh` for its
listed model. OXAP Codex sends `off` with published `none`. Copilot steps up to
`medium` when it is the first published effort. An `auto` effort is rejected.

Keep the output and exit status. This is a Build slice with no runtime callers.
Repeat the relevant daemon, bridge and picker journeys when wiring those callers.
