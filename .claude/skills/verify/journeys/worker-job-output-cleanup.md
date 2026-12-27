# Check per-job cleanup in the worker brief

Use the metadata-only setup with a fresh evidence directory and a free loopback
port. The synthetic Desktop peer receives the actual opening of a todo worker.

```sh
NODE_PATH="$PWD/packages/daemon/node_modules" bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/copilot-desktop.ts 19386 worker-outputs
```

Read `opening.txt`. Check that a job gets fresh build and scratch subfolders for
its disposable installs and temporary homes. Check that the brief calls for
cleanup on success, failure and interruption, after preserving evidence and
waiting for that job's own processes. Cleanup covers only the subfolders the job
created, so workers sharing the roots can keep running.

To reproduce the disk effect, put a synthetic SQLite fixture in one disposable
home and a sentinel in a sibling job's home under the same scratch root. Exit the
fixture writer and confirm both files remain. Measure `df -k` before writing
and after removing the fixture job's subfolder. Its blocks should be returned
while the sibling sentinel stays readable.
