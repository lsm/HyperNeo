# Neo's work.start reuses an idle worker in the same place

When Neo calls `work.start`, the daemon first looks for a recorded worker of the same
adapter, idle (`done`) in the same folder, that holds no open todo and was never marked
unusable, and that already worked on the same ask. If one exists, it is compacted when its
adapter confirms compaction, receives the message, and the receipt says `reused: true` with its
ref. Otherwise a new session starts; a worker of another ask is never reused.
A human start always creates a new session. Use ask-worker-affinity.md for the
recorded-history and pack-exclusion proof.

Use the shared isolation setup in `../SKILL.md`, then:

```sh
RUN=$(mktemp -d /private/tmp/hn-work-reuse-XXXXXX)
mkdir -p "$RUN/home"
env -i HOME="$RUN/home" PATH="$PATH" NODE_ENV=test HYPERNEO_DATA_DIR="$RUN/data" \
  LOG_LEVEL=error bun .claude/skills/verify/work-start-reuse.ts "$RUN"
```

The helper boots an isolated in-process daemon on an ephemeral port with a synthetic Git
folder and a synthetic open ask naming a repository. It calls `work.start` on the
`hyperneo` adapter through the daemon's operation registry: as Neo, as the human, and as
Neo again. Then it binds both workers to open todos and calls it as Neo once more.
Last, it leases that new worker too, opens a session in the folder the way a human
does, binds it to a finished review todo, and calls `work.start` as Neo for a build
todo. Every start names provider, model and effort; the helper registers the
local mock Anthropic API as the provider so those starts pass the identity gate.
No real provider key is needed.

End state, from `evidence/work-start-reuse.json`:
- `first.record` records the starter, ask, todo, machine, folder and harness for the new worker.
- `humanStart.newSession` is true.
- `neoSecond.reused` is true; its ref is an existing worker, and the session count is unchanged.
- `sameRoleBusy.reason` is `worker_busy`: a further round waits for its assigned worker.
- `neoThirdAllLeased.reused` is false; it is a new session, and the count grew by one.
- `neoBuildBesideFreeHumanReviewer.gotReviewer` is false: the free human-opened
  session is never reused, so the build gets a new session and the count grows by one.
- `mainThreadStartedSessionSql` is 0: these starts record and pick workers through the
  database gateway, with no started-session SQL on the daemon's main connection.

`evidence/session-reuse-dispatch.json` additionally records a fresh session under
`per_todo` and a fresh worker under `per_ask` when the ask's workers hold other todos.
It also makes one worker's compaction return unconfirmed and checks that the next
todo starts fresh and records `not_confirmed` in its `worker_reuse` fact.
When an assigned role is busy, a new round does not start a different worker;
if the todo cannot be queued, the refusal says no message was sent.
The helper also forwards a start through the destination's real RPC door while
an unrelated worker is idle. The forwarded start creates a fresh session. Remote
`per_ask` waiting is not implemented by this route.
Starts with no todo or a todo owned by another Neo also start fresh when the
daemon cannot determine which matter's reuse setting applies.
If opening the reuse question fails, work still starts using the default and Neo
receives a note about the missing card.

The helper also creates a synthetic Git repository and starts a prepared coding
reviewer through `work.start`. It advances the synthetic pull request head and
checks `evidence/prepared-role-reuse.json`: the next head uses the same reviewer,
while changing a stable preparation parameter starts a different reviewer.
