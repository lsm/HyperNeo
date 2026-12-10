**A card lists the todos it covers, and an upgrade keeps today's holds.**
Run `.claude/skills/verify/with-run.sh bash -c '.claude/skills/verify/card-todos-upgrade.sh "$RUN" 9367'`
(set `VERIFY_MOCK_PORT` when 8000 is busy). The script starts an isolated daemon,
stops it, rewrites its database to the shape before cards had a `todos` list
(three legacy cards, no `todos` column, and historical `ask_id` references)
and starts it again. The fixture removes the standalone-card constraints that
depend on `todos`. The runner restores those constraints and the `matter_id`
columns after the historical migrations read the fixtures.

End state, printed by the script:

- `q-ask` (no todo), `q-one` (one todo) and `q-start` (a Start card) read
  `["held"]`, `["waiting"]` and `["waiting"]` in `todos`.
- `held`, an approved todo under the ask-level question, is still unstarted
  after the queue has admitted `free`, the same todo in an ask with no card.
  `free` then fails with `invalid_place`, because the fixture has no worker
  folder; the journey proves admission, not a worker run.

- two older `closed_unverified` rows read `done` (it had started) and `removed`
  (it never started), and their ask reads through `neo.matter.read`.
- an older `failed` row in an open ask reads `blocked` by `failure` with its reason, one in
  a settled ask reads `removed` with its reason, and both asks read through `neo.matter.read`.

The script exits non-zero when a list or a rewritten row is wrong, or `held` starts.
