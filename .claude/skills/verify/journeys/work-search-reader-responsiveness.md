# Work search stays responsive during vector storage waits

Use SKILL.md's in-process RPC setup with
`PROOF=.claude/skills/verify/work-search-reader.ts`. There is no provider turn
or HTTP mock; omit the 8000/8001 preflight. The helper owns an ephemeral daemon,
empty test HOME/data/DB and a refusing GitHub stub. No real DB or keys are used.

Run once with the default 1200 ms modeled storage wait, then in another fresh
directory pass `0` after the run directory for the ordinary-data control. Both
invoke the real `work.find` operation with only the HyperNeo adapter and seed
10,020 complete synthetic indexed messages and 384-dimensional vectors.
Embedding is deterministic; no model download or external adapter is contacted.

The fault fixture delays the first vector statement on whichever thread executes
it, then executes the real SQLite read and ranking unchanged. Its worker entry
imports the real production worker with the same wait instrumentation. It is a
deterministic storage-wait responsiveness regression, not a reproduction or
attribution of the live 4.3-second physical storage delay. Natural probes on
50,000 file-backed rows were 24–29 ms and did not reproduce that delay.

End state: semantic search returns the retained session, all indexed row/body/
embedding hashes are identical, maximum main heartbeat lag is below one second,
and a separate process's actual health RPC stays below 250 ms while the read is
waiting. The delayed search RPC itself intentionally exceeds 250 ms; this is not
a hot-query latency pass. The no-delay control separately requires SQL and the
public search RPC below 250 ms. Save `evidence/observed.json` and
`vector-reads.jsonl`, including failed or inconclusive results.

Before the fix, the wait runs on main and the responsiveness assertions fail.
Commit that failing proof before production edits. After the fix, a persistent
reader serves the searches; errors reject without main-thread
disk fallback. The supported no-disk `:memory:` configuration remains explicit.
The helper closes its probe, WebSocket and daemon in finally. Browser rendering,
real embedding quality, physical I/O bounds and deployed performance are separate.

Pinned Bun1.4.2 ordinary controls take 55.81 ms RPC / 13.21 ms SQL natively
and 70.51 / 18.46 ms through IPC. The modeled-wait case retains a 1262 ms RPC,
4.60 ms main lag and 0.37 ms independent health. Full retained SHA is
`3ce3df87dac94246be56038cdeb31538cdada8cdbec0e051bcc289a358ae501c`.

For the Node-hosted online-test boundary, add `0 bridge` after a fresh run
directory. This runs the same public search via the existing isolated IPC host
and a real native Bun worker. Typed arrays are not preserved by its JSON IPC;
the tests-first request lost its vector length and returned no semantic match.
The request DTO must carry numeric arrays and reconstruct the query vector in
the worker. Require the same semantic snippets/ranking and retained hash.

The bridge regression is committed before its DTO fix: semantic work.find
returned no match when the typed array became an object. The fixed bridge and
native controls both return the expected match/snippets with the same complete
retained hash; the fixture symlinks its own Bun binary into its refusing stub
PATH so its IPC host uses the same pinned runtime as the daemon.

For contention pass `1200 native priority` (or `1200 bridge priority`) after
a fresh run directory. Two distinct real searches each wait 1200 ms. Searches and
turn-embedding reads have their own reader, so the status and page RPCs sent during
the first search must finish within 600 ms, while that search is still running.
With one shared reader they finish only after it, at about 1270 ms.

For a large database run `PROOF=.claude/skills/verify/search-read-cost.ts`. It fills
200,000 synthetic turns with full-text indexing and vectors. Search for `synthetic words`
must return 20 chats with exact snippets across all kinds and when limited to the 50 Claude
turns in the shared index. Searching for `synthetic 199999` must still match only turn 199999.
These searches and a vector-only match must
stay under 250 ms, as must the pending-turn reads. A concurrent status read must finish first.

For adapter fan-out pass `1200 native fanout` (or `1200 bridge fanout`). The
helper creates only synthetic Codex state and Claude project directories in its
empty HOME, activating the three search families. Include closed sessions because
the indexed Claude history has no live transcript. One work.find must return the
retained HyperNeo and Claude semantic matches with no unreachable adapter, and
all 10,021 complete indexed bodies/embeddings must retain their hash. The two-slot
baseline drops claude-code as queue-full; three slots admit this normal fan-out.

For rejection recovery pass `1200 native recovery` (or `1200 bridge recovery`).
A three-family search fills admission; another text is rejected. After the first
drains, retry that same rejected text within the two-second reuse interval.
Require no unreachable adapter and both retained matches, with unchanged stored
hash. The baseline reuses the rejected promise; failed-entry eviction recovers.

## Idle memory and restart latency

Run .claude/skills/verify/search-reader-idle.ts using proof-run.sh on a
disposable macOS daemon, once on the base and once on the candidate. Use a fresh
test HOME and data directory for each. The proof seeds 20,000 ranking vectors
and 12 large synthetic Codex rollouts. It uses the production search readers
with precomputed vectors and real WebSocket status, message-page and health
calls. No external model turn is used.

Compare the first search after each 66-second quiet period with its immediate
repeat. Check that both queries in every pair return 20 semantic hits each.
Compare the physical footprint during searches, during a status-only burst,
during eight spaced mixed bursts and after the final quiet period. Keep the
samples and response counts even if the memory target is missed.

For footprint numbers comparable to a compiled daemon, compile the same
probe with the release worker entry points. Use Bash from the repository root
and a short temporary path for the local sockets.

```bash
RUN=$(mktemp -d /private/tmp/hn-idle.XXXXXX)
ENTRY=$(mktemp packages/.hn-idle.XXXXXX)
mv "$ENTRY" "$ENTRY.ts"
ENTRY="$ENTRY.ts"
trap 'rm -f "$ENTRY"' EXIT
mkdir -p "$RUN"/{home,tmp,bin}
for command in security gh open codex; do
  printf '#!/bin/sh\nexit 1\n' > "$RUN/bin/$command"
  chmod 700 "$RUN/bin/$command"
done
printf '#!/bin/sh\nprintf "[]\\n"\n' > "$RUN/bin/claude"
chmod 700 "$RUN/bin/claude"
sed 's@../../../packages/@./@g' .claude/skills/verify/search-reader-idle.ts > "$ENTRY"
read -r -a workers <<< "$(bun scripts/compiled-worker-entrypoints.ts)"
bun build --compile --compile-autoload-package-json --root=packages \
  --target=bun-darwin-arm64 --define 'process.env.NODE_ENV="test"' \
  --outfile="$RUN/probe" "$ENTRY" "${workers[@]}"
env -i HOME="$RUN/home" PATH="$RUN/bin:/usr/bin:/bin:/usr/sbin" \
  TMPDIR="$RUN/tmp" NODE_ENV=test HYPERNEO_DATA_DIR="$RUN/data" "$RUN/probe" "$RUN"
```

The probe prints timing and memory samples and writes
`$RUN/evidence/search-reader-idle.json`. The times cover ranker and
database work. Deterministic vectors exclude model startup and inference.
