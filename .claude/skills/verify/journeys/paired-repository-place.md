# Start a todo in a paired Git repository

Use the isolated setup in ../SKILL.md with Bun 1.5.0 and a fresh evidence directory.

```sh
VERIFY_PROOF_PREFIX=p bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/paired-session-archive.ts --same-matter --repository
```

The helper pairs two disposable daemons. Neo copies the repository place from
`work.find` into `neo.todo.add` without a path in human chat. A synthetic worker
acknowledges compaction so no model turn is needed.

Require exit zero. In `archive.json`, check that `repository.added.todo.state` is
`doing`, `received` is 1 and `ownerExit` is 0. The same Git identity on an
unrelated existing folder must produce `unrelated` equal to `invalid_place`.
The owner also has a Git repository in its managed read mirror. Starting there
must return `mirror.reason` equal to `invalid_place` with a read mirror detail.
An unavailable model makes a missed folder check observable as `unsupported_model`
without launching another worker.

Check that `unrelatedDetail` names the folder and daemon and recommends a fresh
`work.find`. After the owner stops, retrying the original place must return
`offline.reason` equal to `unreachable` with the original folder and daemon.

Before the fix the add returned success but the todo was blocked and unbound.
