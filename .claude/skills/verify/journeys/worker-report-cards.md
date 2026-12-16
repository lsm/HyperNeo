# Check question state for a completed worker turn

Run the [worker status reply journey](worker-status-reply.md) with
`report-cards` after `plan-signoff preview-worker`. Record a delivery to the
current worker and return its completed turn while the worker stays running.

With 20,000 archived sessions, measure up to the first receipt lookup. The first
direct todo, matter, question, session, pack or input read costs a modeled
350 ms. Require positive cardsMs, zero replyReads, unchanged plan and job IDs,
rejection of the stale draft and exit 0. Later notification reads are excluded.
