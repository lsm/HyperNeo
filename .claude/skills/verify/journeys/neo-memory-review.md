**Neo's memory review fires once after 20 human messages, never before.**

Build web first, then run
`VERIFY_MOCK_PORT=<free port> .claude/skills/verify/with-run.sh bash -c 'bash .claude/skills/verify/neo-memory-review.sh <free port> "$RUN"'`.

The script opens root Neo and waits for its single `memory_review` schedule (every 15 minutes,
cursor at the end of the row's readable `note`, `Neo memory review after ask N`, and each
wake keeps the note it was delivered with as its title in Neo's conversation; it starts at the
latest ask). It sends 19 synthetic human messages
through `neo.message.send`, then makes the pending check due by moving its job's `run_at` in
the run's own DB. PASS needs: `skipped_not_due` and no review after 19 asks, with the schedule
still active; `fired` and exactly one `Memory review:` daemon note in Neo's transcript after
ask 20, listing asks 1 to 20; the note ending in the last ask's sequence while the delivered wake's
recorded title still reads `after ask 0`; and `skipped_not_due` again on
the next check. Evidence: `evidence/memory-review-message.json` and
`evidence/memory-review-runs.txt`.
