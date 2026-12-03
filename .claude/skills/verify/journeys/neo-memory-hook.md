**Neo memory reaches Neo's turn from the human's own words.**

Run `.claude/skills/verify/with-run.sh bash -c 'bash .claude/skills/verify/neo-memory-hook.sh 9341 "$RUN"'`
with a free `VERIFY_MOCK_PORT` (the capturing mock also binds that port plus one).
Build web first, as for every launch.

The script starts an isolated daemon behind `mock-api-capture.ts`, which logs each model
request body to `mock-api.log` and forwards it to the ordinary mock. It checks that a
local-user `memory.save` is refused with `memory_not_authorized` and that a local-user
`memory.search` finds a seeded memory. Memories are seeded with SQL into the run's own DB,
because only Neo may write. SQL-seeded rows have no vector until the English search starts
the background fill; the embedder queue runs those passages before the next query. A Chinese `memory.search` must find the English memory through the
vector arm and an unrelated Chinese query must return nothing. The daemon loads the real
multilingual model; set `VERIFY_MODEL_CACHE` to an existing `cache/transformers` directory to
copy it instead of downloading about 280 MB. It then sends a human Neo message with
English keywords and waits for the model request to carry the injected memory. Those
keywords can match even when the injection hook uses its 3 s vector budget and falls back to BM25.
It then sends a four-sentence Chinese paragraph with an oversized first sentence
and a second sentence about daemon tests.
The paragraph shares no BM25 terms with the saved English memory. The capture checker
requires that memory in the paragraph's own model context, after the paragraph appears
in the request. PASS requires both turns to carry their matching memory. Worker-report
skipping is covered by `neo-plan-hook.test.ts`.

For a daemon launched outside test mode, startup begins warming the embedding worker
before any turn. On a cached-model start, check that the server becomes ready without
awaiting `Embeddings ready`. Measure main-loop delay during startup and model load
and require no sample above 1 s.

The daemon's structured JSONL log emits `neo_memory.injection_vector` once per
completed eligible injection lookup. Count `metadata.outcome` values: `used` means
the vector arm supplied candidates to fusion, `timed_out` means BM25 alone, and
`no_hits` means the vector arm completed without candidates. The timeout fraction
is `timed_out` divided by all three counts. For a delayed-vector fixture, require a
semantic hit and `used` after 300 ms and a keyword hit and `timed_out` after 3 s.
The event must contain no prompt or memory content. Explicit `memory.search`
calls must not emit this event.
