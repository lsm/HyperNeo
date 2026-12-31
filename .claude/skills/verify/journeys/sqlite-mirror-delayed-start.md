## SQLite mirror contention after a delayed start

Run `sqlite-contention.ts` using the isolated DB setup in
[the contention journey](sqlite-contention-owner-evidence.md), with Bun 1.5.0.
The test-only mirror wrapper delays request processing by 650 ms, longer than
the previous 500 ms lock hold. It signals shared memory immediately before the
actual mirror's immediate transaction attempts BEGIN. The holding gateway worker waits
for that signal with a five-second failure deadline, then holds for another
500 ms, exceeding the 250 ms slow-query threshold. Startup time cannot consume
the contention window. Only the synthetic fixtures coordinate this handshake;
production workers and their SQLite settings are unchanged.

Before the fix, the helper exits nonzero with `project-mirror forwards slow SQL`.
After the fix, require exit zero, five contention rows, the persisted project
alias, and a forwarded slow SQL event from the mirror with its original worker
timestamp and request identity. Save `observed.json`, `events.jsonl` and the exit
code outside the disposable run, then delete its synthetic database and home.
