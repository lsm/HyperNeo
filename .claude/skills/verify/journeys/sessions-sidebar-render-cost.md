# The sessions sidebar stays quiet with hundreds of chats

Follow SKILL.md for resources, build and cleanup. The helper starts an isolated
daemon with 200 synthetic chats, pairs a headless Chrome with a synthetic code,
opens `/sessions` at 1024x1366 with 4x CPU throttling, renames 20 chats through
the daemon one at a time, then switches between five chats.

```sh
NODE_PATH=<playwright node_modules> VERIFY_BROWSER=<chrome binary> \
  bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/sessions-sidebar-perf.ts sidebar-after
```

`<label>.json` holds `rowsAtOpen`, `openTaskMs` (page load until the rows
settle), `perUpdateTaskMs` (main-thread time per renamed chat) and
`perSwitchTaskMs` (main-thread time per chat switch, including the chat view).
A label containing `-n<count>` seeds that many chats; `-updateprofile` and
`-switchprofile` record CPU profiles of those steps.

Compare a base build against the change build with the same settings. The
focused contract is the render-count test in `SessionList.test.tsx`.
