**A worker report keeps its kind in Neo's session messages.**
Run `RUN=$(mktemp -d "${TMPDIR:-/tmp}/hn-kind-XXXXXX")` then
`bun .claude/skills/verify/worker-report-kind-check.ts <free-port> "$RUN"`.
It refuses 8399 and a busy port, starts a real isolated daemon in test mode
with its own HOME and DB, authenticates with that run's local credential,
opens root Neo and registers a synthetic Claude Code peer. The peer then runs
the real CLI twice: `hyperneo send <neo> --kind done "PR #1 opened."` and a
plain send with no kind.

End state: `$RUN/observed.json` holds both accepted receipts and the two
`neo_session_messages` rows read read-only, with `report_kind` `done` and
`null`. The script exits non-zero when either is missing and stops its daemon
even when an assertion fails. Save `observed.json`, then remove the run
directory. No provider, model turn or GUI is involved.
