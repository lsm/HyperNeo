# Archive after Claude Desktop refuses the first task message

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/claude-desktop-refused-opening.ts verify
```

The isolated daemon uses the existing Claude Desktop CLI fixture. Start a
worker through the RPC with native message delivery refused. Confirm that
Desktop imported the session, the RPC refused delivery, and the todo has no
session binding. Finish the todo and run the normal release pass. It should
find and archive the imported worker through the Desktop helper.

Expect one import, zero deliveries, one release candidate, and one archive in
the proof output. Before the fix, the release candidate count was zero.
