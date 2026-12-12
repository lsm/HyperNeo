# A manual work.start binds its todo, and later sends reach the worker

When Neo starts a worker by hand with `work.start {todoId}` for a todo that has
not started, the daemon binds the started worker to that todo and marks it
`doing`. A later `work.send {ref, todoId}` then goes to that worker instead of
waiting for a todo start that never comes.

Use SKILL.md's isolated proof wrapper with a fresh evidence directory:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/work-start-binds-todo.ts
```

The helper boots an isolated in-process daemon with the local mock Anthropic
API, seeds an accepted ask with one unstarted todo, and calls `work.start` on
the `hyperneo` adapter as Neo over MCP, naming the todo. After the worker's turn
ends it calls `work.send` with the same todo and waits for the message in the
worker's SDK input.

End state, from `evidence/work-start-binds-todo.json`:
- `afterStart.state` is `doing` and `afterStart.ref` is the started worker.
- `send` is accepted, and its stored input targets the worker (`verb: send`).
- `followUpReachedWorker` is true.

On a build without the fix, `afterStart.state` stays `todo` with a null ref,
the input targets the todo, and `followUpReachedWorker` is false.
