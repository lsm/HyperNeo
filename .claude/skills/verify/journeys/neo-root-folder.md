# Neo consumers resolve the root session's workspace folder

Run the helper through the shared isolated proof wrapper:

```sh
bash .claude/skills/verify/proof-run.sh <absolute-fresh-evidence-dir> \
  .claude/skills/verify/neo-root-folder.ts <absolute-fresh-evidence-dir>
```

The second argument is both the wrapper's evidence directory and the helper's
argument for a non-temporary synthetic workspace outside the checkout. The
helper owns a synthetic daemon database and local Git repositories with no
provider credentials, model listener, real GitHub repository or live daemon.

It first binds a synthetic root Neo session to the default data-directory Neo
folder, initializes the home there and confirms the `work.find` RPC folds a
child session into that root. After a daemon restart it repoints the same root
session row's `workspace_path` at the synthetic relocated folder and requires:

- the `neo.home.init` and `neo.home.read` RPCs resolve and read documents
  under the relocated root;
- the `work.find` RPC folds the relocated child session into the relocated
  root while leaving the old default child session in its own place;
- project mirroring creates no project for the relocated repository;
- the root session keeps its stored `workspace_path`.

Require exit 0 and `neo-root-folder.json` with `verified=true` and
`resourcesClosed=true`. This covers the daemon RPC door used by the web UI;
the daemon does not serve static web assets, and no browser layout or real
model turn is exercised.
