# work.activity.read pages a snapshot and resumes from it

`work.activity.read` with no cursor pages every `work_sessions` row as
`work.state` under one baseline cursor. Resuming from that baseline returns
what changed while the pages were read.

Build web first (the launcher waits for `/`), then:

```sh
VERIFY_MOCK_PORT=<free port> .claude/skills/verify/with-run.sh \
  .claude/skills/verify/work-activity-read.sh <free port>
```

The script creates two HyperNeo sessions, reads the snapshot one row per page,
archives one session after the first page, follows `next` to the end and then
resumes from the baseline. Pages go to `<run>/evidence/pages.jsonl`.

Pass: every page carries `snapshot: true` and the same `cursor`, the pages
cover every row, the resume holds the archived session as `work.state` with
`archived: true`, and a read from the resume's cursor is empty. It ends with
`PASS:` and exits 0.
