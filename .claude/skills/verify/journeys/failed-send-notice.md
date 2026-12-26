# A message that cannot be sent shows as failed

```bash
bash .claude/skills/verify/proof-run.sh <fresh-abs-dir> \
  .claude/skills/verify/failed-send-notice.ts
```

The helper owns an isolated daemon with `NODE_ENV=test` and no provider key. A
`submitted` message left with no delivery job is settled by the reconcile pass,
and a send to an archived session is refused. Both rows must end `failed` with
one `messages.statusChanged` notification each, so open chats update.
