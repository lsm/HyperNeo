# The chat page is read off the main thread

Opening a chat reads the human's messages with their photos and thumbnails. On
a busy disk that read takes seconds, and on the main thread it froze every
other request. The helper starts an isolated daemon, seeds 50 photo messages,
opens the page and one photo through the RPC door, and records every query on
the chat history tables that the main connection runs.

```sh
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/ask-page-cost.ts
```

It fails when the main thread runs any of them. Evidence is
`ask-page-cost.json` (the queries, reply time, longest main-thread hold and a
hash of each result) and `proof.log`.
