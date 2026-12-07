# Release superseded workers

When a finished todo gets a replacement worker, the previous daemon-owned
worker is also eligible for archive. If a live todo still uses a previous
worker, the thread stays open. A live claim protects a worker even while its
new binding is still being recovered.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/todo-release-probe-sessions.ts verify
```

The isolated daemon starts with a todo that finished eight days ago and whose
replacement already has a release receipt. Its first refresh must archive the unbound superseded worker
and leave the one bound to live work active. Read those session states in
`todo-release-probe-sessions.json`. Before the fix the superseded worker also
stays active. The fixture uses no model or provider.
