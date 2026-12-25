# Release a paired worker when its todo finishes

Run the paired daemon fixture in todo release mode with a fresh evidence directory.

```sh
VERIFY_PROOF_PREFIX=p bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/paired-session-archive.ts --todo-release
```

Two isolated daemons pair through RPC. Only the first holds the finished todos.
Only the second has the worker records and the checkout. The first sweep
revisits a previously skipped worker. Check that the draft survives and the
session stays active. The fixture removes its synthetic draft and runs the
sweep again. The second daemon must report the session archived through RPC.

Check the release entry in `archive.json` for one archive and five active
sessions. These cover a human name, human input, a live binding, long-lived
reuse and missing ownership. The worker host also archives a session in
its scratch folder. A session left by a refused start stays active until its todo
ends, then `leftByRefusedStart` reads `archived`. Check that the new release operation refuses a human RPC
caller and a second forwarding hop. Require a zero wrapper exit and a clean peer shutdown.
