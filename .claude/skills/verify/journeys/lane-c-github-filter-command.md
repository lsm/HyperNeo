# Atomic GitHub filter preference writer construction

Run proof-run.sh with lane-c-github-filter-command.ts under Bun. Shared setup owns
synthetic HOME/data, scrubbed environment, free ports, saved evidence and owned data
cleanup. Give each seeded Space a unique synthetic workspace directory; the real schema
enforces it.

Start the real app, stop captured processors and finish SDK body copying. Enable
only GitHub RPC configuration with polling/webhooks off. Seed two watched rows
through watchRepo and retain their public row contract. Seed a distinct source creation time and an unrelated Space with polling configured but
intent false, so repository-constructor replay would be visible. Read results back through the listConfig RPC.

Commit failing tests first: command absent/unregistered, seven command contracts
fail, native worker refuses the new op. Cache and freshly prepare the source UPSERT and the watched enabled UPDATE; deliberately prove all four main guards throw, then reset their counter.
The actual command must run only on the native DB writer. Both native and inline
gateway already own its IMMEDIATE transaction; never add a transaction/retry in
the command or construct the legacy GitHub repository per call.

Assert the real listConfig RPC shows the new filter and every watched field, the watched rows
are unchanged, the caller time and existing creation time survive, and unrelated
Space state/backfill intent stays untouched. 
Invalid ids keep the current error. Unit contracts include empty-Space/default
and repeated filter updates. Hold a competing WAL writer: the command stays
pending, public config reads the old committed settings and system.health stays
responsive, then all new state becomes visible after release. Retain queue wait,
latency, bytes, event-loop lag, RSS and WAL metrics; a deliberately held command
is not a 250 ms latency pass.

Reject admission and drop an actual successful committed reply through the
worker transport. Each attempt posts once with no automatic replay or main-side
fallback; committed reply loss still leaves the committed settings in place.
The current public filter RPC now uses this command and has a separate wiring
journey; this fixture retains direct command receipt contracts. Its false
publicMutationActivated field describes construction-only invocation in this proof.
Pin all five helper-module hashes and the existing worker transaction contract.
Save github-filter-command.json; stop sockets/processors, close lock and
clean up app in finally before wrapper removes data. Never touch live daemon,
port 8399, real credentials or deployment; Neo owns deployment smoke.
