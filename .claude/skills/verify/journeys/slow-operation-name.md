# A slow operation is named in the lag archive

Most requests use one door, `operation.invoke`. When a reply takes 10 s or more,
the `request.slow_reply` record must say which operation it was, for example
`operation.invoke:work.find`, and must never hold the request's input.

```bash
bash .claude/skills/verify/proof-run.sh <new absolute evidence folder> \
  .claude/skills/verify/slow-operation-name.ts
```

The helper boots an isolated test daemon, sends one `work.find` over the real
WebSocket and holds the daemon for 10.3 s when it arrives. End state: every
slow-reply record for that request names `operation.invoke:work.find`, the lag
tally ranks it by that name, and the search text appears nowhere in the archive.
Exit status is non-zero on any miss.
