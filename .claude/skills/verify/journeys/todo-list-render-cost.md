# A long todo list stays cheap to refresh

Follow SKILL.md for resources, build and cleanup. The helper starts an isolated
daemon with one card holding 200 live todos (every fourth names a file, so file
preview rows are included), pairs a headless Chrome with a synthetic code, opens
Your work at an iPad-sized 1024x1366 viewport with 4x CPU throttling, and waits
until all 200 rows show.

```sh
NODE_PATH=<playwright node_modules> VERIFY_BROWSER=<chrome binary> \
  bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/neo-todo-list-perf.ts after
```

It then sends 20 `neo.changed` events 400 ms apart, each making the page refetch
the snapshot, and records main-thread time per refresh from Chrome's
performance metrics. `<label>.json` holds `firstRenderMs`, `rows`,
`idlePer400Ms` and `perRefresh.taskMs`; `<label>.png` is the list. A label
ending in `-profile` also writes a CPU profile.

Compare `before` (base build) against `after` (change build) with the same
settings. A refresh that changes no todo should cost about the same as one
that leaves the list alone; a cost that grows with the number of rows is a
regression. The focused row contract is `NeoAskTodos.rows.test.tsx`.
