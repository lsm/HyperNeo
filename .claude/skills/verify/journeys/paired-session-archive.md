## Neo archives finished work on a paired daemon

```bash
VERIFY_PROOF_PREFIX=pa- bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/paired-session-archive.ts
```

The helper pairs two isolated daemons on ephemeral loopback ports and invokes
`neo.session.archive` as a bound Neo through MCP on A. B archives the worker it
started and returns its receipt, including the retained dirty worktree. Read
the session and its conversation through B's RPC and check the draft on disk.
B refuses a doing todo, a running turn, an unmarked session, and an attempt to
forward archive beyond B. The baseline stops at the paired-device refusal and
shows the session stayed active. A synthetic Claude Desktop handoff takes longer
than the default peer deadline. The paired archive waits for the owner's
actual handoff refusal instead of timing out at the transport.

Repeat with `--desktop-unarchive` after the script path. This starts with an
archived Claude Desktop fixture and checks that paired unarchive also returns
the owner's handoff refusal after the default peer deadline. Each invocation
uses fresh daemons so a previous helper failure cannot affect the result.

`archive.json` also records the lifecycle replies through Neo on A. No model
or provider is used. The helper shuts down both daemons before the wrapper
saves the evidence and removes their temporary data.
