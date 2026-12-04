# Retain focused discussion context after its preparation card is retired

Read shared isolation rules. Build web, pick a fresh RUN, and run this proof. Preflight port 8000 for its owned loopback model; never stop another
process. The daemon and web server use ephemeral ports:

```bash
cd packages/web && bun run build && cd ../..
RUN=$(mktemp -d /private/tmp/hn-focused-ask-XXXXXX)
mkdir -p "$RUN/home" "$RUN/bin"
env -i HOME="$RUN/home" PATH="$RUN/bin:$(dirname "$(command -v bun)"):/usr/bin:/bin:/usr/sbin" \
  NODE_ENV=test ${VERIFY_MOCK_PORT:+VERIFY_MOCK_PORT=$VERIFY_MOCK_PORT} HYPERNEO_USE_DEV_PROXY=1 HYPERNEO_DATA_DIR="$RUN/data" LOG_LEVEL=warn \
  NODE_PATH=<directory containing playwright> VERIFY_NODE=<node executable> \
  VERIFY_BROWSER=<headless Chromium executable> \
  bun .claude/skills/verify/focused-ask-session.ts "$RUN"
```

Only a synthetic dev-proxy key is registered through the provider RPC into the
test DB. External MCP servers and app launchers are disabled.

The real daemon MCP door records a synthetic ask and a readable HyperNeo source.
An ordinary source card must not bind the ask. A prepared card with focused:true
must save ask.focusedSession; a missing source is refused. After retiring all
questions and restarting only this test daemon, neo.snapshot retains the captured
session identity, provider and safe opener on the ask, with no question present.
Headless 1440px/390px checks retain the captured session context without the
duplicate header Open session pill. The retained Human-led discussion todo's
logo + Open reopens the session and Back returns; no duplicate card fallback is
rendered. Cases with no remaining visible opener use the card fallback in
neo-open-controls.md. Question-card and per-todo openers are
covered by neo-open-controls.md, including both light and dark themes. Retain screenshots, observed.json, web.json and receipts.

A synthetic tracked dispatch and work.status turn end exercise the actual daemon
refresh job and relay delivery into Neo's stored input. Its report names ask, todo
and dispatch, keeps the final message verbatim and explicitly says status only:
do not act, reply, forward or treat it as approval. Ask and todo results stay open
and unchanged. This proves the relay envelope, not spontaneous model compliance.
It does not drive native Desktop or add outcome integration (#8411).

Run neo-questions, neo-todo-runner, neo-ask-record, neo-ask-entries, neo-reply-to and
neo-prompt unit contracts, NeoAskTodos web contracts, and bun run check. The helper
owns and closes its daemons, server and browser in finally; keep cleanup.json.

Regression recipe for the Open dedup: run both ordinary and outcome modes. The
fixture's Human-led discussion todo remains doing and linked to the focused
session after its questions retire. Its todo Open must be the sole opener; the
card fallback must be absent. The old browser step instead waits for Open
session: Positioning discussion and times out. Preserve that before failure,
then verify the todo opener enters the session and Back restores the same card.
Await asynchronous delivery-input fixture writes before using the dispatch ID;
an unawaited ID is a Promise that cannot cross the DB-worker boundary and fails
before the browser surface is reached.

The helper seeds an accepted historical ask for its unrelated work fixture.
Use new-work-source.md for the real proposal and human-approval path.

## Idle focused worker

Run this metadata-only proof through the shared isolation wrapper:

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" \
  .claude/skills/verify/focused-worker-idle.ts verify
```

The helper seeds two doing todos on the same ask with 61 minutes of idle time.
After the actual scheduled refresh, the public WebSocket snapshot must keep
the focused todo doing and show the ordinary todo blocked as stalled. The
pre-fix checkout stalls both. Retain the snapshot JSON, log and exit status.
No model turn is required. The runner contract covers reminders at 20 and 40
minutes and the redispatch decision for started work.
