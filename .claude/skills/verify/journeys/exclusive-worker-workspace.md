# Exclusive daemon worker workspace

Read `../SKILL.md` and use its isolated proof wrapper with pinned Bun:

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/exclusive-worker-workspace.ts
```

The helper creates a synthetic source repository with a local submodule and
rejects one session insert through a SQLite trigger. It confirms that rollback
releases the claim and removes the checkout and its branch. It then calls
`work.start` with `exclusiveWorkspace: true` on the local HyperNeo adapter. It
checks that the checkout is linked to the source Git repository and has an
initialized submodule under the fixture's `GIT_ALLOW_PROTOCOL=file` setting.
It tries another worker in that checkout and a direct
chat through a symlink to a subdirectory. Both are refused.
The real Claude SDK sends a turn to a synthetic loopback model. While that turn
is held, `neo.session.archive` refuses to archive it and `work.cleanup.sweep`
keeps it live. The helper finishes the turn and archives the owner. It checks
that no process still holds the checkout, which is kept because it has a
submodule. Sending and reopening are refused. A second owner starts in a fresh
checkout.

A separate synthetic repository supplies linked checkouts with published work,
Finder metadata, and settings written by the daemon's Claude settings writer.
Both archive and sweep reclaim those checkouts. Archive preserves a database,
edited settings, a tracked edit hidden from status, an open file, and a replaced
checkout path. Reopen still refuses the reclaimed owner when its stored workspace
names the source directory. Reclaim removes the daemon-created branch after
pinning the branch tip and reflog commits, and retains a branch checked out
elsewhere. A local commit left in the reflog and `ORIG_HEAD` is recoverable
from a retained ref after cleanup removes its checkout. A commit created and
reset during remote verification leaves its checkout in place. A subsequent
sweep keeps a draft with only a local tracking ref. After the draft becomes
reachable from an origin branch, sweep drops its recovery ref and preserves a
separate unpublished draft.

Read `observed.json` and require a zero exit code from the wrapper.

For the retry of previously retained archived work, run:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/archived-exclusive-recheck.ts
```

The sweep removes five released checkouts with stale keep markers, including
sparse checkouts with the generated nonsparse index setting and a Git fetch
record. It removes their sparse ownership records and keeps the fetched commit
reachable under a recovery ref. After the fixture publishes the commit, a
second sweep removes the recovery ref.

Custom and tracked settings, hard links, an untracked deliverable, an open
session's checkout, unexpected sparse settings, and invalid or hard-linked
fetch records remain intact.
