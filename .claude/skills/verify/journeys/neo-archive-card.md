### Neo archives sessions the human approved on a card

Neo may archive only workers the daemon started. For any other session it asks
one archive card; one press by the human archives them all.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-archive-card.ts
```

The helper owns an in-process daemon with a bound synthetic Neo session (real
MCP `invoke` calls) and three HyperNeo sessions with no start record; a doing
todo works in the third. It checks:

- `neo.session.archive` refuses the first session with `not_started_by_us`.
- `neo.question.ask` with `archive.refs` refuses text that hides a listed title
  (`archive_body`), then accepts the card when every title is shown.
- An open card authorizes nothing.
- The local human answers it over `operation.invoke`. The daemon archives the
  two idle sessions, keeps the busy one active, and queues one mailbox note to
  Neo listing each ref with `archived` or `refused (live_todo: ...)`.

Evidence: `archive-card.json`. No model, provider, GitHub or real data is used.
Chat remarks, other refs, remote refs and the todo release path are covered by
`tests/unit/1-core/operations/neo-archive-card.test.ts`.
