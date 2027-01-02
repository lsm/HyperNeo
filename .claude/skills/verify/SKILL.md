---
name: verify
description: Prove a HyperNeo change works by running an isolated daemon and web UI and driving it like a user. Use before saying a change is done.
---

# Verify HyperNeo

Run the change where a user would meet it: an isolated daemon, its RPC door and
its web UI. Lint, types and unit tests are not proof. Every helper named here
lives next to this file in `.claude/skills/verify/`. Run commands from the repo
root of your worktree.

For advanced tool settings, check [saved disabled skill IDs](journeys/tool-settings-disabled-skills.md).

For DeepSeek plan checks, verify [the thinking level at session open](journeys/deepseek-thinking.md).

For the OpenAI Responses bridge, check [stream endings](journeys/responses-stream-end.md).

For CLI route startup, check [the production listener](journeys/cli-route-startup.md).

For standalone Mac builds, check [native embeddings and desktop health](journeys/mac-release-embeddings.md).

For a version bump, check [release version metadata](journeys/release-version-metadata.md).

For `@` in the composer, check [no file list](journeys/composer-at-files.md).

Check `bun --version` before proof jobs. Select the pinned Bun 1.5.0 binary's
directory on PATH when the host default differs. The wrapper carries that PATH
into its isolated child environment and CLI subprocesses.

Use Node 24 for focused Vitest contracts, matching CI. Keep the pinned Bun on
PATH for daemon proof subprocesses.

For Copilot quota recovery, check [compact replay](journeys/copilot-compact-replay.md).

For message search maintenance, check [backup completeness](journeys/search-maintenance-backup.md).

For SQLite mirror contention, check [a delayed worker start](journeys/sqlite-mirror-delayed-start.md).

For the shared search and usage refresh, follow [transcript refresh](journeys/transcript-refresh.md).

For the usage table on model ranking, check [the usage table result](journeys/usage-table-rank.md).

For isolated Claude subscription usage, follow [the usage verification journey](journeys/anthropic-usage-isolated.md).

For Command Code balances, check [partial credit replies](journeys/command-code-usage.md).

For a frontmost window that refuses a pixel click, check [modal panels](journeys/desktop-modal-panel.md).

For keypad Enter on a background menu, check [menu keys](journeys/desktop-menu-keys.md).

For a Mac driver update, check [Epic Games Launcher input](journeys/desktop-epic-input.md).

For macOS launch candidates, check [empty app bundles](journeys/desktop-empty-bundles.md).

For the desktop app consent prompt and its revoke button, check [all-apps consent](journeys/desktop-all-apps-consent.md).

For a desktop todo the human asked for directly, check [no approval card](journeys/desktop-direct-instruction.md).
For the sites on a desktop proposal card, check [proposal sites](journeys/desktop-proposal-sites.md).
For a site added during the work, check [the site card](journeys/desktop-site-card.md).
For a site added by a todo the human asked for directly, check [the direct site](journeys/desktop-direct-site.md).

For a turn stuck on a confirmation, check [stop then archive](journeys/stale-waiting-turn.md).
For an idle matter reminder, check [stalled ask wake batching](journeys/stalled-ask-wake.md).
For a proposal retry with child matters, check [todo order](journeys/proposal-family-order.md).
For the goal a new matter is opened with, check [the matter goal](journeys/neo-matter-goal.md).

For desktop call responsiveness, check [audit write contention](journeys/desktop-audit-lock.md).
For stops on slow storage, check [durable Desktop stop markers](journeys/desktop-stop-marker-lag.md).

For desktop action placement, check [worker report validation](journeys/worker-report-action.md).

For a question relayed after the worker stopped, check [the ended turn relay](journeys/worker-question-turn-end.md).

For combined delete approvals, check the [client confirmation](journeys/combined-approval-clients.md)
and the [exact dialog journey](journeys/worker-delete-dialog.md).

For the Desktop banner on a new approval card, check [the approval banner](journeys/approval-banner.md).

For an open or queued approval, [change the page before the click](journeys/live-click-approval.md).
For an open card whose page changes, check [the open card check](journeys/desktop-open-card-check.md).
For the Open button on a Claude permission question, follow [Claude question Open](journeys/claude-question-open.md).

For a revision refusal after approving a desktop click, use the [approved
click journey](journeys/worker-approved-click-revision.md). If every guard read
advances the revision, [check the native guard](journeys/desktop-approved-click.md).
For an approved step, delete or account card whose page changes elsewhere, [check the
shared comparison](journeys/desktop-approved-card.md).
For a delayed payment decision, check [payment approval delivery](journeys/payment-wait.md).
For an approved payment whose page changes before the press, check [the host's
payment facts](journeys/desktop-payment-facts.md).
For input that carries a window revision, check [a fresh revision](journeys/desktop-fresh-revision.md).
For a named click whose verification read stops early, check [an incomplete target read](journeys/desktop-incomplete-target-read.md).
For a window state returned with an input's reply, check [the next input](journeys/desktop-reply-window-state.md).
For an ordinary press under Whole task, check [the stated effect](journeys/desktop-stated-effect.md).
For shared desktop grants and input checks, follow [app scope and input](journeys/desktop-shared-input.md).
For host recovery and cancellation, check the [desktop request loop](journeys/desktop-request-loop.md).
For Windows and Linux host startup, check the [control endpoint](journeys/portable-control.md).
For a Windows todo, check [native field input](journeys/windows-desktop-input.md).
On an unlocked Windows desktop, verify [visible focus and text](journeys/windows-desktop-focus.md).
For Windows and Linux driver builds, check the [staged worker](journeys/portable-driver.md).

For daemon and sidecar access, check [desktop peers](journeys/desktop-peers.md).
For the Desktop host connection and private worker pipes, follow
[desktop transport](journeys/desktop-transport.md).

For a todo that ends while its desktop call waits, check [the host's end of the
todo](journeys/desktop-end-todos.md).

For Codex opening turn ownership, check [start delivery keys](journeys/codex-start-turn-id.md).
For a finished queued Codex turn, check [the worker response](journeys/codex-worker-response.md).
For an app that started before the bridge, check [private server recovery](journeys/codex-private-server.md).
For Codex starts on slow storage, check [session naming responsiveness](journeys/codex-session-name-responsiveness.md).
For Codex Desktop project lookup on slow storage, check [project reuse and creation](journeys/codex-project-lookup-lag.md).

For Codex Desktop sends, check [per-thread ordering and app-server traffic](journeys/codex-send-observer-traffic.md).
For Codex follow-ups on slow storage, check [worker sandbox marker reads](journeys/codex-sandbox-marker-lag.md).

For concurrent Codex status reads, check [project roots per batch](journeys/codex-batch-roots.md).

For Claude Desktop presence, named folders and the Neo fallback folder, follow
[work listing on slow storage](journeys/work-find-folder-lag.md).
For long Codex turns, check [transcript read volume](journeys/codex-large-turn.md).

For multi-day block counts, check [the lag event archive](journeys/lag-event-archive.md).

For card cancellation, follow [Cancel an open card](journeys/cancel-cards.md).

For disabled inbox choices, check [card refresh feedback](journeys/inbox-card-refresh.md).
For a refused card action, check [question refusal feedback](journeys/question-refusal-feedback.md).

For slow Copilot CLI lookups, check [discovery and startup](journeys/copilot-cli-start.md).
For Copilot starts on slow project storage, check [execution folder admission](journeys/copilot-start-folder-lag.md).
For Copilot starts on slow worker storage, check [record checkpoints](journeys/copilot-start-record-lag.md).

For Copilot discovery on slow storage, check [worker ownership reads](journeys/copilot-ownership-reads.md).
For listing owned Copilot work on slow storage, check [worker records](journeys/copilot-worker-records.md).

For resuming owned Copilot work on slow storage, check [receipt restoration](journeys/copilot-resume-inputs.md).
For withdrawing Copilot input on slow storage, check [receipt lookup](journeys/copilot-withdraw-receipt-lag.md).
For archiving and restoring Copilot work on slow storage, check [archive record replacement](journeys/copilot-archive-record-lag.md).

For work listing, status and turn history on slow storage, check [driver file reads](journeys/work-driver-slow-storage.md).

For client lookups on slow storage, check [health and login checks](journeys/executable-lookup-lag.md).

For the project list, check [workspace folders and sessions](journeys/project-list-worker.md).
For workspace identity writes, check [identity persistence](journeys/nightly-identity-writes.md).

For legacy repository ownership, check [nightly backfill](journeys/nightly-repository-backfill.md).

For archived Claude checkouts, verify [the sweep retry](journeys/claude-checkout-retry.md).
For archiving Claude Desktop sessions on slow storage, check [the fresh session record read](journeys/claude-archive-record-lag.md).

For project cleanup access, check [cleanup session bindings](journeys/cleanup-session-bindings.md).
For Cargo output shared by workers without a todo, check [the last owner archive](journeys/worker-cargo-output-without-todo.md).

For Cargo output from Claude Code background starts, check [the worker shell](journeys/claude-background-cargo.md).

For a Cargo cache tag without a trailing newline, check [the signature-only tag](journeys/worker-cargo-cache-tag.md).

For existing no-todo Cargo output, check [the unreceipted build root](journeys/worker-existing-cargo-output.md).

For the nightly Desktop sweep, check [the sweep line in review delivery](journeys/nightly-desktop-sweep.md).

For handoffs on slow storage, check [publication and reading](journeys/handoff-slow-storage.md).

For Claude SDK queries on slow storage, check [resuming while settings are written](journeys/sdk-query-settings-lag.md).
For slow Claude token counting, check [the chat context refresh](journeys/sdk-context-summary.md).
For empty Claude SDK settings in archived checkouts, check [settings cleanup](journeys/sdk-worktree-settings-cleanup.md).

For tracked settings written by older Claude Desktop workers, check [legacy Desktop settings cleanup](journeys/legacy-desktop-settings-cleanup.md).
For Neo session setup on slow storage, check [directory creation](journeys/neo-session-directory-lag.md).
For SDK transcript edits on slow storage, check [output removal and maintenance](journeys/sdk-transcript-edit-lag.md).
For SDK workspace lookup on slow storage, check [provider switching and session deletion](journeys/sdk-transcript-path-lag.md).
For deletion during a provider switch, check [SDK transcript edit order](journeys/sdk-transcript-edit-order.md).
For query startup during a provider switch, check [SDK resume after a rewrite](journeys/sdk-resume-after-rewrite.md).

For work-start paths on slow storage, check [branch browsing and checkout creation](journeys/work-start-path-lag.md).
For worktree lookup on slow storage, check [reopening a chat](journeys/worktree-restore-lag.md).

For mailbox retries, check [P2 handoff batching](journeys/neo-attention-mailbox-handoffs.md).
For mailbox entries without a message UUID, check [fallback identity](journeys/mailbox-fallback-identity.md).

For nightly wake delivery, check [the mailbox recipient](journeys/nightly-wake-recipient.md).
For nightly workspace discovery, check [local project identities](journeys/nightly-identity-folders.md).
For project cleanup, check [project history](journeys/cleanup-project-history.md).
For cleanup during a worker start, check [reserved and superseded checkouts](journeys/reserved-checkout.md).
For cleanup during Codex reuse, check [reuse before binding](journeys/reuse-before-binding.md).
For checkout cleanup after a todo moves workers, check [moved worker cleanup](journeys/moved-worker-cleanup.md).
For nightly cleanup deferral, check [recent human activity](journeys/nightly-idle.md).
For nightly topic counts, check [all-time topic counts](journeys/nightly-topic-counts.md).
For bulk topic changes, check [topic merges](journeys/topic-merge-worker.md).
For matter topic edits, check [worker writes](journeys/topic-worker-write.md).

For recording a focused discussion, check [outcome persistence](journeys/discussion-outcome.md).

For shorthand references across open matters, check [project lookup reuse](journeys/shorthand-project-reads.md).

For duplicate pull request proposals, check [project repository reads](journeys/matter-project-reads.md).

For a todo that waits on a review of one exact head, check [the pr_reviewed check](journeys/pr-reviewed-check.md).

For UI merge approvals, check [raw screenshot attachments](journeys/merge-raw-screenshots.md).

For withdrawn merge approvals, check [same-head reissue](journeys/merge-signoff-reissue.md).

For human merge notices, check [candidate handoffs](journeys/candidate-handoffs.md).

For merge sweep inventory, check [open pull requests](journeys/merge-open-rows.md).

For review comment candidates, check [current review heads](journeys/review-heads.md).

For pull request visibility, check [watch list filtering](journeys/ledger-watch-list.md).

For oversized Neo photos, check [shrinking before send](journeys/neo-oversize-photo.md).

For the web gallery More panel, check [source and Copy](journeys/web-gallery-more.md).
For assistant and Neo photos, check [both message galleries](journeys/web-assistant-photos.md).
For saved image attachments, check [the titled gallery](journeys/saved-image-gallery.md).
For session photos and Read images, check [one paged row](journeys/web-session-photo-row.md).
For relay-only session media, follow [Read images and video uploads](journeys/relay-session-media.md).
For web conversation media tiles, check [media-list tiles](journeys/web-conversation-media-6b.md).
For playback in Neo replies, check [inline audio and video](journeys/neo-reply-playback.md).

For phone Open on a Claude Desktop session, check [direct remote links](journeys/claude-phone-open.md).

For explicit Remote Control starting a stopped helper through a running Desktop starter, check [the starter live check](journeys/claude-open-through-starter.md).

For archive choosing a saved helper whose folder is gone, check [the folderless helper check](journeys/claude-archive-folderless-helper.md).
For an imported Desktop worker whose first task message is refused, check [archive after refused delivery](journeys/claude-desktop-refused-opening.md).

For released Claude Code workers, check [the saved background transcript](journeys/claude-background-archive.md).

For Codex archive with retained checkouts or missing Git metadata, check [the worktree retention journey](journeys/codex-archive-retention.md).
For retrying retained Codex worktrees on a later sweep, check [retained worktree cleanup](journeys/retained-codex-worktree-sweep.md).
For Codex snapshot identities and sweep vetoes, check [archive metadata](journeys/codex-archive-metadata.md).
For blocked bindings during a retained checkout sweep, check [worktree owner scope](journeys/retained-sweep-owner-scope.md).

For keeping that starter alive past Desktop's idle stop, check [the keep-alive run](journeys/claude-starter-keepalive-30min.md).

For worktrees left behind by online tests, check [a second pass in one checkout](journeys/online-space-test-retry.md).

For what sessions ask an extension, check [session hooks](journeys/session-space-hooks.md).
For scope, task search and queued replay, check [the scope boundary](journeys/scope-session-boundary.md).
For settings, adapter traits, roles and job retention an extension registers, check [Space registrations](journeys/space-registrations.md).
For the system prompt text an extension adds, check [prompts on and off](journeys/system-prompt-extension.md).
For opening a workflow worker's session, check [Space on and off](journeys/workflow-session-open.md).

For the task message table and its triggers, check [task rows](journeys/task-rows-space-owned.md).

For the model settings jump and remote sign-in, check [drawer language and navigation](journeys/drawer-model-language.md).

For offline and missing-provider retries, check the [parking budget](journeys/delivery-wait-budget.md).
For a delivery that changes owners while waiting, check [the replacement claim](journeys/delivery-wait-claim.md).

For a waiting message in chat, check [Add a provider](journeys/chat-add-provider.md).

For provider sign-in in Neo’s drawer, check [codes and local callbacks](journeys/drawer-provider-sign-in.md).

For Neo’s model in the drawer, check [the chat picker and next reply](journeys/drawer-neo-model.md).
Before Neo has sent a reply, check [the model row in a fresh browser](journeys/drawer-initial-neo-model.md).
For a new provider without fallbacks, check [all drawer choices](journeys/drawer-model-catalog.md).

For provider keys in Neo’s drawer, check [key entry and reconnect](journeys/drawer-provider-keys.md).
For the drawer’s localized copy and region changes, check [the provider review](journeys/drawer-provider-review.md).

For checked provider saves, verify [both save calls](journeys/provider-key-save.md).

For a typed provider key, check [a replacement against a warm cache](journeys/provider-key-check.md).

For web and desktop colors, check [Accent Color](journeys/accent-color.md).

For stalled file access, check [build health and restart recovery](journeys/file-health.md).

For retained worker checkouts, check [saved sweep reasons](journeys/sweep-checkout-reasons.md).

For releasing managed job checkouts, check [worker checkout identity](journeys/worker-checkout-identity.md).
For cleanup after APFS remounts, check [checkout identity across remounts](journeys/worker-checkout-remount.md).

## Rules

- Owned HTTP preview servers must await `app.guardRequest(request)` before
  routing and return any non-null refusal. After guard API changes, run the
  focused transport regression in `journeys/verify-http-guards.md`.
- Never start, stop or mutate the human's daemon. Isolated runs never use port
  8399, `~/.hyperneo` or a copy of a real database. Journey 15 only reads logs.
- No provider key in the environment, real or fake. `launch.sh` starts from
  `env -i` with `NODE_ENV=test`, a temp `HOME`, and its own data dir and DB, so
  credential discovery is off and keys stay in that DB, never the keychain.
- In-process WebSocket proofs authenticate with `readLocalCredential()` only
  after asserting that `HYPERNEO_DATA_DIR` points inside their fresh synthetic run.
  Never print that disposable credential or use the human's data directory.
- When a phone operation is available over Relay and HTTPS, prove both routes
  with the same disposable paired phone credential.
- Model turns go to a local mock of the Anthropic API (`mock-api.ts`, the same
  server CI's dev-proxy mode uses) on the mock port (8000 unless VERIFY_MOCK_PORT
  overrides it). Give the isolated daemon the
  dev-proxy key over RPC (step 3 below), never through its environment.
- GitHub is normally a stub: `gh` on the daemon's `PATH` answers `gh pr view` from
  `<run>/pr.json`, refuses everything else (including `gh auth token`) and logs
  every call to `<run>/evidence/gh.log`. Nothing reaches github.com.
  When the user requests real quota measurement, `journeys/coding-ledger-live-cost.md`
  defines the read-only public-metadata exception: a parent CLI bridge, fresh
  daemon homes and no credentials passed to the daemon. Other journeys retain
  the refusing stub and network isolation.

For a delayed recovery after a move, check [the replacement claim](journeys/todo-replacement-claim.md).
For a worker cut off by restart, check [moving a signed step](journeys/retarget-restart.md).
For a move with a long delivery history, check [the write lock](journeys/todo-move-lock.md).

For automatic worker starts, check [Codex catalog fallback](journeys/codex-catalog-fallback.md), [model limits](journeys/automatic-model-limits.md), [attached daemons](journeys/attached-todo-routing.md), [provider defaults](journeys/provider-routing-defaults.md) and [harder work](journeys/harder-todo-start.md).

For the Neo model across open views, check [saved selection](journeys/neo-saved-model.md).
For Neo model settings, check [no Neo percentage](journeys/neo-no-compact-percentage.md).

For Neo's mid-turn compaction, check [the hard limit](journeys/neo-hard-limit.md).

For moving a legacy data-root Neo folder to the worker root on startup, check
[the folder move journey](journeys/neo-folder-move.md).

For missing timeline links, check [mixed session references](journeys/timeline-mixed-sessions.md).

For slow timeline reads, check [session lookup timings](journeys/timeline-lookup-timing.md).

For Neo timeline media, check [media references and preview authorization](journeys/neo-timeline-media.md).
For Neo timeline answer eligibility, run the [covering index journey](journeys/neo-timeline-answer-index.md).

For Neo timeline answer scope, check the [restartable upgrade](journeys/neo-timeline-answer-scope.md).

For the oldest database a daemon still opens, check [the upgrade floor](journeys/upgrade-floor.md).

For Neo timeline ask reply state, check the [backfill and publication writes](journeys/neo-timeline-ask-reply-state.md).

For the staged Neo timeline, check [answer and delivery parity](journeys/neo-timeline-staged-payload.md).

For browser cleanup, follow [Verify the desktop sweep](journeys/desktop-sweep.md).

For timeline RPC registration, run the [Linux before-and-after gate](journeys/neo-timeline-rpc.md).

For two Web builds already using the timeline RPC, compare [history placement](journeys/neo-timeline-placement.md).

For the Web reader on the timeline RPC, run the [before-and-after browser journey](journeys/neo-timeline-web.md).

For desktop capacity, follow [Fill the desktop slots](journeys/desktop-capacity.md).

For Locked Use handoffs, follow [Check the shared guardian](journeys/desktop-shared-guardian.md).

For a desktop call refused after a locked relaunch, follow [Check the paused Locked Use reply](journeys/desktop-locked-use-paused.md).

For worker window ownership, follow [Check window leases and Chrome cleanup](journeys/desktop-window-leases.md).
For Chrome's window creation or tab ID errors, follow [Check Chrome open-tab errors](journeys/desktop-chrome-open-tab-errors.md).

For blank pages while Locked Use covers the Mac, follow [Read a page under the Locked Use cover](journeys/locked-use-cover-visible.md).

For desktop queue notices, follow [Check a waiting worker’s reply](journeys/desktop-queue-notice.md).

For desktop action serialization, follow [Check desktop input isolation](journeys/desktop-action-lock.md).

For clicks over overlapping controls, follow [Desktop click over overlapping controls](journeys/desktop-ambiguous-click.md).

For a click by coordinates in a plain text view, check [the text area click](journeys/desktop-text-area-click.md).

For a value set or typed beside a password field, check [the password field](journeys/desktop-password-value.md).

For a click on a control scrolled out of view, follow [Desktop click on a target out of view](journeys/desktop-target-visible.md).

For Desktop reads under Locked Use, follow [Read a covered browser window](journeys/desktop-sibling-read.md).

For the Desktop window and menu bar icon, follow [Reopen a closed Desktop window](journeys/desktop-window-reopen.md).

For a Neo reply while the relay phone is offline, use [relay reply push](journeys/relay-reply-push.md).

For queued Relay hub messages and redial after a network change, check [hub waits](journeys/relay-hub-waits.md).

For a refused recovery submission, check [failed claim restoration](journeys/oxap-recovery-refusal.md).

For OXAP interruptions, check [disconnect during cancellation](journeys/oxap-cancel-disconnect.md).
For Neo prompt changes on OXAP Codex, check [thread replacement and transcript continuity](journeys/neo-oxap-codex.md).

## Launch

Build web for the current checkout HEAD before launching. A bundle from an older
commit intentionally reloads on connection and can invalidate browser setup.

```bash
cd packages/web && bun run build && cd ../..
.claude/skills/verify/launch.sh 9311 "$RUN"
export HYPERNEO_DATA_DIR="$RUN/data"
```

- Pick any free port except 8399. `launch.sh` refuses a busy port, and refuses
  if the mock API's port is taken. The mock defaults to 8000; set
  `VERIFY_MOCK_PORT` to run parallel isolated sessions beside each other (the
  daemon's dev-proxy base URL follows it).
- If the host denies `taskpolicy` or `nice` priority changes, set
  `VERIFY_NORMAL_PRIORITY=1`; isolation is unchanged. `VERIFY_REPO` selects
  the source checkout for shared upgrade tooling only.
- `$RUN` is a fresh `hyperneo-verify.*` directory. Create it by wrapping the
  journey in `with-run.sh`, which stops its service groups before removing
  the run on success, failure and interrupt (`VERIFY_KEEP_RUN=1` keeps the
  directory and prints the path), or by hand with
  `mktemp -d "${TMPDIR:-/tmp}/hyperneo-verify.XXXXXX"` plus
  `trap '.claude/skills/verify/stop.sh "$RUN" && rm -rf "$RUN"' EXIT` in the owning shell. It holds `data/`
  (DB), `home/`, `bin/gh`, the logs, the pid files and `evidence/`.
- Ready signal: `ready: http://127.0.0.1:<port>  run dir: <run>`. The daemon log
  shows `HyperNeo Test Server` and `Database: <run>/data/daemon.db`.
- The daemon logs nothing in test mode. Set `VERIFY_LOG_LEVEL=error` (or `info`,
  `debug`) on `launch.sh` to see its errors in `daemon.log`.
- Keep launch and proof in the same owning shell with a `stop.sh` EXIT trap;
  exiting a tool shell can terminate its children before the next tool call.
- A separate watchdog stops the daemon and mock groups when the owner exits,
  even if SIGKILL prevents shell cleanup. It checks every five seconds and
  expires runs after three hours by default. Set `VERIFY_RUN_MAX_SECONDS` to
  give a launch a different age limit in seconds. Save evidence before manually
  removing a run directory left by SIGKILL.
- At startup, the wrapper or a standalone launch sweeps same-user verify
  services reparented to PID 1 for runs at least three hours old. Services
  launched by the current skill carry their owner PID so long-running active
  runs are skipped. The sweep reads the process table without opening the old
  run directories.

Headless browser helpers accept `VERIFY_BROWSER` for an installed Chromium
executable and `NODE_PATH` for existing Playwright dependencies. A cached browser
directory may be incomplete: if launch reports missing framework files, retain
the error and report browser proof as pending. An aborted launch is not a pass;
do not change browser permissions or system settings to work around it.
An installed browser that aborts with `SIGABRT` or `EPERM` is blocked too. Keep
its launch log and use component evidence as a fallback, explicitly leaving
screenshots and visual layout unverified.
If browser origin approval is denied, retain that refusal and leave visual proof
unverified. Do not retry through another browser or transport to bypass it;
release the helper and preserve its daemon evidence before cleanup.
Trust the wrapper exit status, not a helper's PASS line. A closed-database error
from background Neo recovery during shutdown makes the daemon proof fail, even
if its reader assertions passed. Retain the log; ask-bookkeeping-actions provides
a listener-free MCP/public-reader/audit proof, without claiming daemon startup
or shutdown verification.

A narrow viewport does not enable touch media queries. For pointer-dependent
phone/tablet proofs, create a browser context with `hasTouch: true`, assert
`matchMedia('(pointer: coarse)').matches`, and send with the visible button's tap
interaction. Retain fine-pointer coverage independently of viewport width.

The shared proof-run.sh wrapper forwards only these explicitly selected browser
dependency paths, alongside VERIFY_CLAUDE. Other parent environment values stay
scrubbed; set the browser paths on the wrapper invocation when using --web.

Give it a model, once per run (stored in the run's DB only):

The RPC helper reads the isolated daemon's owner-only `local-rpc.credential`,
unless VERIFY_CREDENTIAL selects a paired synthetic client. Set HYPERNEO_DATA_DIR
to the fresh run's data directory; anonymous WebSockets are refused. Never point
a verification command at the real credential file.

For headless browser pairing through an API request context, send the preview's
Origin header with POST /pair. Browser-origin redemption installs an HttpOnly
cookie in that context. A request without Origin returns a credential for native
clients instead. Keep synthetic pairing codes and credentials out of evidence.

```bash
VERIFY_PORT=9311 bun .claude/skills/verify/rpc.ts rpc:providers.create \
  '{"params":{"providerId":"anthropic","displayName":"Anthropic (dev proxy)","kind":"built_in","authType":"api_key","isEnabled":true,"isDefault":true,"sortOrder":0},"credentials":{"apiKey":"sk-devproxy-test-key"}}'
```

## Attended fixture browser pairing

For the retired session skill setter, run the [Tools panel journey](journeys/tools-retired-skill-setter.md).

For the message-copy and Mermaid hit-area fixtures and their sibling journeys,
READY includes a fresh
`pairCode` and `pairBase`. Import `pairMessageCopyBrowser` alongside the journey's
browser checker and call it once with the owned Playwright browser and READY.
The function lives in `neo-whole-message-copy-web.mjs`; the sibling fold,
hit-area and Mermaid helpers re-export it.
It redeems the synthetic code through the real `/pair` endpoint and returns
`storageState`. Pass that state to every desktop/touch browser context, alongside
its viewport and clipboard permissions. Reuse the state across sibling checkers;
the pairing code is single-use. Only use the fresh isolated fixture's fields.
Never reuse a human profile or the live daemon's credential for browser proofs.

## Accepted ask fixtures

For journeys that exercise unrelated behavior on historical work, the
`accepted-ask-fixtures.ts` helper seeds a historical ask or records a synthetic
approval. These are setup only. Use `journeys/new-work-source.md` to verify the
actual Neo MCP and human RPC approval path.

For synthetic todo drafts, `withTodoOperationWork(name, input)` in
`packages/daemon/tests/unit/helpers/todo-work.ts` supplies a work kind and
estimate while retaining the caller's named facts. Pass the original input
when exercising work kind or estimate admission itself.

## In-process RPC proofs

For operation schema failures, check [input and result errors](journeys/operation-validation-errors.md).

On macOS, run `bash .claude/skills/verify/resource-check.sh` before every heavy
verification job or dependency install. It checks `memory_pressure` and disk
space; stop if free memory is below 25% or disk space below 25 GiB. Run only
one heavy job at a time (proof daemon, suite, full check or build), and wait
for it to finish and clean up before starting the next. Reuse one checkout
and its dependencies; do not create baseline worktrees just to compare proofs.
The resource check must succeed before launching a job; chain it with `&&`
or use a shell with `set -e`. For example:

```bash
bash .claude/skills/verify/resource-check.sh && bun run check
```

Portable wrappers invoke this macOS-only check on Darwin; Linux must not require
`memory_pressure` or `/System/Volumes/Data` to enter a journey.

For full daemon unit runs used by an SDK upgrade, also isolate HOME and TMPDIR:
startup fixtures can otherwise scan the owner's native-session directories.
Run the existing suite under `with-run.sh`, retaining its output outside RUN:

```bash
bash .claude/skills/verify/resource-check.sh && \
bash .claude/skills/verify/with-run.sh bash -c '
  mkdir -p "$RUN/home" "$RUN/tmp" "$RUN/bin"
  cp .claude/skills/verify/gh-stub.sh "$RUN/bin/gh"
  env -i HOME="$RUN/home" TMPDIR="$RUN/tmp" PATH="$RUN/bin:$PATH" \
    BUN_INSTALL="$(dirname "$(dirname "$(command -v bun)")")" \
    TERM=dumb NODE_ENV=test ./scripts/test-daemon.sh
' > /absolute/persistent-evidence/daemon-unit.log 2>&1
```

For this isolated unit setup, leave `HYPERNEO_DATA_DIR` unset. The synthetic
HOME already isolates `.hyperneo`; SDK resolver fixtures exercise that default
cache path. Metadata-only daemon proofs still use their explicit `RUN/data`.

In a standalone clone beneath a directory named `tmp`, Biome can ignore its `.`
target because the repository excludes `**/tmp`. If `format:check` reports zero
files, run the same check chain with that one command replaced by
`bunx biome format packages scripts .github *.json *.md`. Keep the failure log
and report the explicit-directory equivalent separately; do not change the
repository's ignore rules to accommodate a temporary checkout.

If bare macOS `mktemp` still chooses a restricted system temp directory, run
the shell-based guards under Bash with `mktemp() { /usr/bin/mktemp -p "$TMPDIR"
"$@"; }; export -f mktemp`, where `TMPDIR` is the writable directory already
selected above. Explicit-template calls and proof isolation remain unchanged.

For a metadata-only Bun helper taking `[arguments] <run>`, use:

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory "$PROOF" verify
```

The wrapper checks disk space, creates a disposable HOME/data/TMPDIR, saves
the helper's evidence JSON and log outside that run, then immediately removes
its temporary daemon data. It preserves failure status and never deletes the
run if saving evidence fails. Keep baseline and fixed evidence in separate
directories; the helper must close its resources in finally.
Let the owning parent remove data after the helper process exits; deleting home
or data inside the helper can race native-worker filesystem teardown.

Git checkout proofs use a synthetic origin and isolated Git configuration.
Use an injected disk-usage reading to exercise a multi-GiB warning without
allocating multi-GiB fixture data. Follow the [read checkout disk warning
journey](journeys/neo-read-checkout-disk-warning.md) for healthy and oversized
mirrors.

Shell wrappers that own daemon processes must translate INT/TERM to exit 130/143
as well as registering EXIT cleanup. Preserve cancellation status and evidence
before `with-run.sh` removes the run; an EXIT trap alone is insufficient. Wait
for active work in an interruptible background job and forward cancellation to
that job and its children. Create `$RUN/.preserve-run` before producing evidence
and remove it only after saving succeeds; `with-run.sh` retains marked runs even
after a save error or cancellation.

Reader proofs that trap SDK-message SQL must finish startup body copying before
measuring reader work or acquiring a competing writer. After seeding fixtures,
call `waitForSdkBodyCopy(raw)` from `wait-for-sdk-body-copy.ts`, then capture body
hashes and enable the measurement guard. It waits for the real completion or
rollback marker with a deadline; never seed those markers to bypass migration.
Use the transcript/single-message helpers' `--defer-body-copy` mode to exercise
late startup copying deterministically.
The wrapper trims TMPDIR's trailing slash so HOME/data paths match helpers'
normalized run paths, including macOS's default TMPDIR.
For native Unix-socket fixtures, select `TMPDIR=/private/tmp` when invoking the
wrapper to keep the fresh HOME's socket paths within the OS path-length limit.
If the allowed temporary root is longer, `VERIFY_PROOF_PREFIX=r-` shortens the
wrapper's run name without changing its isolation or cleanup.
Export a writable TMPDIR for web tests, build tooling and git commands too;
their temporary files can otherwise fail before verification starts.
The wrapper forwards NODE_PATH and VERIFY_BROWSER for browser helpers; its
child environment remains otherwise scrubbed.
Set TMPDIR to an existing writable temporary directory when the host restricts
the default temp location; the wrapper creates its disposable run there.
For the full macOS native smoke, pass `TMPDIR=/private/tmp` directly to its child.
Nested connected-device sockets must stay within the OS path-length limit.

For a Node compatibility-adapter proof, `VERIFY_PROOF_RUNTIME=node` selects
`node --import tsx` with the same isolated environment and cleanup. This tests
the independent Node adapter seam; Node remains unsupported as a daemon runtime.

If a metadata helper cannot bind its own listener (for example EPERM or an
ephemeral port 0 reported as EADDRINUSE), preserve its log and mark daemon proof
blocked. Use a journey's listener-free proof only for the narrower surface it
explicitly covers; unit results do not establish a successful daemon run.
Helpers requiring /private/tmp also need TMPDIR=/private/tmp. Never weaken host
protections to make a proof run.


The wrapper forwards an explicitly selected VERIFY_CLAUDE path for native SDK
proofs. It does not forward provider credentials or the human's configuration.

Some journeys provide a `PROOF` helper that owns its daemon and mock servers.
Use this shared setup with the helper path named in that journey:

```bash
for port in "${VERIFY_MOCK_PORT:-8000}" 8001; do
  if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "verification port $port is busy"; exit 1
  fi
done
# The proof helpers below bind fixed ports and never read VERIFY_MOCK_PORT, so the
# preflight must always cover 8000 even when a parallel session uses an override.
if [ -n "${VERIFY_MOCK_PORT:-}" ]; then
  if lsof -nP -iTCP:8000 -sTCP:LISTEN >/dev/null 2>&1; then
    echo "proof helper port 8000 is busy"; exit 1
  fi
fi
RUN=$(mktemp -d /private/tmp/hyperneo-rpc-proof-XXXXXX)
mkdir -p "$RUN/home" "$RUN/tmp"
env -i HOME="$RUN/home" PATH="$PATH" TMPDIR="$RUN/tmp" NODE_ENV=test HYPERNEO_USE_DEV_PROXY=1 \
  HYPERNEO_DATA_DIR="$RUN/data" LOG_LEVEL=warn bun "$PROOF" "$RUN"
```

For remote model selection, check [provider lookup](journeys/remote-model-provider.md).

For provider settings, check [provider listing](journeys/provider-list-read.md) and [provider states](journeys/provider-states.md).

For session tool settings, check [MCP override precedence](journeys/session-mcp-list.md).

For registry list requests, check [MCP server ordering](journeys/mcp-registry-list.md).

SDK proof helpers disable external registry MCP servers through `mcp.registry.list`
and `mcp.registry.setEnabled` before opening sessions. Inline operation tools remain
available; startup must not depend on downloading an external MCP executable.

When the host restricts the SDK's default `/private/tmp/claude-<uid>` scratch
directory, set `CLAUDE_CODE_TMPDIR` to a fresh directory inside the owned run,
alongside `TMPDIR`. Keep the native SDK sandbox enabled for OS write proofs.

The helper creates its own GitHub stub, uses an ephemeral daemon port, seeds
only its synthetic DB, and closes its resources in finally. Keep its evidence
before removing the run directory. The journey names the checks and any
additional ports; do not also start `launch.sh` for these helpers.

For disk-bounded runs, keep `evidence/` outside the disposable daemon data.
After stopping and waiting for the owned daemon, remove its synthetic data,
HOME and temporary files immediately; retain the evidence and cleanup receipt.
The worker-question-answer-routes helper does this in finally, including failures. See [desktop outcome delivery](journeys/desktop-outcome-delivery.md) for action cards.

Await session creation through the daemon DB facade before inserting dependent
synthetic SDK or task records. Session writes use the asynchronous DB writer;
an unawaited creation can race a foreign-key insert. When a metadata helper mixes
WebSocket writes with synchronous in-process operation transactions, await a
DB-facade session write before invoking the next transaction, so earlier writer
work has committed. `neo-rule-answers.ts` uses this barrier.

When a journey specifies an ephemeral model mock, omit the 8000/8001 preflight.
That helper must bind its model listener to port 0 and redirect both session and
title requests to the assigned loopback URL. Never reuse another run's listener.

A helper that starts another proof process must preserve the selected TMPDIR
or give that child its own temporary directory inside its fresh run. A scrubbed
child environment must not silently fall back to the host's default temp path.

For a helper whose journey specifies no provider turn and no HTTP mock, omit
the 8000/8001 preflight loop. Such helpers own their ephemeral listeners; the remaining isolated environment and
data-directory setup applies.

SDK helpers that explicitly support `HYPERNEO_TEST_DISABLE_SANDBOX=1` may use
that setting for synthetic transport-only checks. Their journey must say so;
this exercises the SDK/MCP path but is not evidence of OS sandbox enforcement.

For mixed healthy and unanswered Codex observer resumes, use
[journeys/codex-unanswered-reconnect.md](journeys/codex-unanswered-reconnect.md).

## Doctor

Dispatch helpers use `codex-desktop-peer.ts` for a synthetic Desktop IPC peer.
They put their run's `bin` first on PATH; the helper stubs `ps` and refuses
`open`, so owner discovery cannot inspect or open the real desktop app.
For compaction proofs the peer can acknowledge compact and interrupt requests.
Have its callbacks write the corresponding rollout markers before replying.
Explicit Desktop steering and thread creation use the IPC peer when it listens. Automatic Codex
sends route by Desktop ownership: while the stubbed probe reports Desktop running
they deliver through owner discovery plus follower steer or turn start, and their
proofs must show no app-server `thread/resume` or native queue call; while it
reports Desktop not running they use the native app-server queue, checking the
loaded list and resuming saved unloaded threads before settings or enqueue, with
already loaded threads never resumed. A running Desktop whose IPC socket is
missing or refuses (the ChatGPT-hosted Codex has none) routes like a stopped one.

```bash
.claude/skills/verify/doctor.sh 9311 "$RUN"
```

Read-only. It checks test mode, that the DB is inside the run dir, that the web
UI is served, that RPC answers, and that the mock model API is up. It ends with
`usable` or `not usable`.

## Drive

- RPC: `VERIFY_PORT=<port> bun .claude/skills/verify/rpc.ts <operation> '<json>'`
  invokes an operation; `rpc:<method>` calls a plain RPC method. A third
  argument keeps the socket open that many seconds and prints the events that
  arrived.
- State: read the run's DB read-only, e.g.
  `sqlite3 -readonly "$RUN/data/daemon.db" "SELECT ..."`. Only the seed and
  check scripts write to it: `seed-todo.sh`, `todo-pr-claims.ts`, `todo-pr-concurrency.ts` (journey 3) and
  `seed-ledger.sh` (journey 4),
  `merge-check.sh` (journey 24), `archive-guard-check.sh` (journey 10) and
  `quote-summary-check.mjs` (journey 18),
  `neo-front-execution.ts` (Front handoff admission fixture),
  `external-reply-check.ts` (journey 23), and `feed-scope.sh` (work-feed-scope). Artifact preview helpers
  (including `preview-media-web.mjs seed`) delegate DB fixture creation to
  `preview-register.ts seed`, only in the fresh synthetic run.
- Web UI: open `http://127.0.0.1:<port>/neo` (Neo) or
  `/session/<sessionId>` (a session) in the browser; read the page text and take
  a screenshot.

## Journeys

List `.claude/skills/verify/journeys/` and read the file for the behavior you are
changing. Do not assume the skill includes those files automatically. Commands
run from the worktree root; helpers stay in `.claude/skills/verify/`.

```bash
find .claude/skills/verify/journeys -maxdepth 1 -type f -name '*.md' | sort
```

Add a new journey as a new file in journeys/; never edit an index. Use a unique,
descriptive filename; a sequential number is optional. Existing journey numbers
remain in their files so older references still work. Each journey ends in a
state a user can observe.

## Evidence

Save `$RUN/evidence/` outside the disposable run and summarize it in the pull request:

- the RPC replies and DB query output for each journey;
- `voice.json` from journey 2 and `gh.log` from journey 3;
- screenshots of `/neo` and the session view;
- the doctor output.

State what you did not verify.

## Cleanup

```bash
kill "$(cat "$RUN/asr-stub.pid")"   # only if journey 2 started it
.claude/skills/verify/stop.sh "$RUN"
```

`stop.sh` stops the service and watchdog groups using the run's PID files, waits for
them to exit, and removes the PID files. The wrapper retains the run directory
if a group survives cleanup. Close
the browser tab you opened. After saving evidence, immediately delete the
temporary daemon data and run directory you created.

## Metadata-only daemon proofs

For unsupported URLs on an existing todo check, verify [URL-only edits](journeys/todo-url-only.md).

For in-process helpers, `disableWorktrees` belongs inside the `config` supplied
to `createDaemonApp`, not among the app options. Build it as
`{ ...getConfig(overrides), disableWorktrees: true }`; `getConfig` does not accept
that field as an override. Verify it through session.create
in a disposable Git repository when worktree isolation matters. Metadata-only helpers that do not exercise jobs must await
`app.jobProcessor.stop()` before seeding fixtures, and use the fresh synthetic DB
without saved goal work. Job journeys explicitly start the processor they test.


Construction-only writer journeys may invoke a registered command through the
isolated daemon gateway and verify its receipt through a public reader. Record
that public mutation callers remain unchanged; repeat the proof through those
callers in the activation slice before claiming the user path moved off main.
For staged pack migrations, record which pack identities select the writer and
which retain their old callback policy; worker failure must not change that route.

A Windows compiled-startup proof also isolates `USERPROFILE`, `TEMP` and `TMP`.
Use native Windows paths for `HOME` and `HYPERNEO_DATA_DIR` (PowerShell
`Join-Path`). The helper passes `SystemRoot` for Windows process startup but
does not inherit provider credentials or the human's executable search path.

A journey that needs no model may start the source CLI directly under `env -i`
with `NODE_ENV=test`, a fresh `HOME`, `HYPERNEO_DATA_DIR` and `--db-path` inside
its run directory. It must preflight its own non-8399 port, retain the daemon log
and RPC evidence, and own an EXIT trap that stops and waits for that exact child.
No HTTP model mock or provider registration is needed. The worker-identity helper
implements this setup; it never touches another process's occupied mock port.

## Native SDK and worker sandbox proofs

After an installed local driver's own journey passes, read its saved health via
work.adapters, then record the exact tested clientVersions with work.health
`{action: "verified", adapter, journey, clientVersions}`. This records evidence;
it does not run the journey. Never mark a live client verified from synthetic
fixture versions, a health self-check alone, or a journey that did not pass.
Only the local human or a bound Neo MCP session may record verification.
Workers report the passed journey, evidence and exact tested versions to Neo;
their MCP caller cannot mark a driver verified.
For health status and notice coverage, use journeys/driver-health.md. Tests skip
automatic health startup jobs; that journey explicitly enqueues the real job in
its isolated daemon before starting its processor.

Native SDK journeys (including `journeys/neo-bash-cap.md`) and CLI sandbox
journeys use scrubbed child-process environments and disposable homes too. They
may supply a literal synthetic API key only to the native Claude child connected
to the helper's loopback scripted model; never to the daemon environment or an
external endpoint. Use absolute `VERIFY_CLAUDE` / `VERIFY_CODEX` executable
paths so the daemon's synthetic CLI peers cannot replace the real OS probe.
These helpers preserve CLI tool results and report simulated Desktop transport
separately from actual OS enforcement. Never disable the sandbox for these proofs.


For configured worker exclusions, check [sparse checkout and archive](journeys/worker-sparse.md).
For exclusions added after worker creation, check [idle worker cleanup](journeys/idle-worker-exclusions.md).

For automatic checkout ownership, follow [todo worker cleanup](journeys/todo-worker-checkout.md).

For disposable builds and scratch, including late writes and session reopening, follow the
[worker output ownership journey](journeys/worker-output-ownership.md).
For two jobs using one workspace, check [independent output cleanup](journeys/shared-workspace-output.md).
For a finished job sharing its output root with retained files, check
[mixed worker output](journeys/mixed-worker-output.md).

For Xcode and AAPT2 intermediates, check [native worker output](journeys/native-worker-output.md).
For restarts inside a build root, check [output recovery](journeys/output-restart.md).
For overlapping cleanup claims, check [sweep recovery](journeys/sweep-resume.md).

For interrupted Codex archives, check [job cache recovery](journeys/fenced-output.md).
For output sweep observations, check [the output sweep receipt](journeys/output-sweep-receipt.md).
For cleanup at the end of an individual job, check [the worker startup brief](journeys/worker-job-output-cleanup.md).

For Cargo in a new Desktop worker, check [both Cargo output paths](journeys/codex-cargo-command-pair.md).
For Cargo intermediate output, check [the Cargo worker journey](journeys/worker-cargo-output.md).
Unverified work folders retain nonempty contents. The
[archive preservation journey](journeys/worker-work-folders.md) checks actual
archive and deletion with synthetic checkouts and runtimes.

For opt-in speech separate from publications, follow [spoken replies](journeys/spoken-replies.md).

For pipeline route reporting, follow [system map routes](journeys/system-map-routes.md).

For a window read missing its revision, follow the
[worker approval recovery journey](journeys/worker-window-revision.md).

For Claude inbox attribution, follow [Claude peer receipts](journeys/claude-peer-receipts.md).

For Claude Desktop start attribution, follow [preparation cost](journeys/claude-preparation-receipt.md).

For notices without a todo, follow [starter credit after a notice](journeys/unbound-notice-starter.md).

For a queued plan step, check [worker changes before dispatch](journeys/queued-worker-target.md).

For plan breakdowns, verify [eligibility reads during concurrent worker startup](journeys/plan-breakdown-reads.md)
and [dispatch reads](journeys/plan-dispatch-reads.md).
Check [parked todos](journeys/parked-todos.md) when changing open pull request detection.
Check [daily merge counts](journeys/daily-merge-count.md) after changing coding statistics.
Check [issue sweep aliases](journeys/issue-sweep-alias.md) after changing repository resolution.
Check [closed pull request history](journeys/closed-pr-ledger.md) when changing todo ledger reads.
Check [coding follow-up reads](journeys/plan-follow-reads.md) and
[folder rechecks](journeys/plan-folder-recheck.md) after sign-off.
Verify [rescue eligibility](journeys/plan-rescue-reads.md) before filling the queue.
Check [report context reads](journeys/worker-report-context.md) and
[status reply reads](journeys/worker-status-reply.md) once the worker starts.
Verify [question wake reads](journeys/worker-follow-wake.md) during follow-up.
For pull request ownership, check [long delivery histories](journeys/turn-delivery-cost.md).

Check [turn history reads](journeys/worker-turn-history.md) for replies with prior turns.
Check [report question reads](journeys/worker-report-cards.md) for the current dispatch.
Check [turn observation receipts](journeys/worker-turn-receipt.md) on a completed turn.
Check [pending note reads](journeys/worker-held-notes.md) when a turn triggers attention.
Check [open questions before notification](journeys/worker-notification-questions.md) after a report.
Check [unmatched pull requests](journeys/unmatched-turns.md) before assigning owners.

For steps linked through other steps, check the [delivered plan brief](journeys/plan-linked-steps.md).
For scope and ordering in the checker handoff, verify [design merge prerequisites](journeys/plan-prerequisite-brief.md).

For plan rechecks, verify [active attempts](journeys/plan-recheck-reads.md).

For failed design link reads, verify [immediate checker retry](journeys/checker-brief-retry.md).

For sign-off card preparation, verify [preview eligibility](journeys/signoff-preview-reads.md) and [publication](journeys/signoff-card-write.md).

For design sign-off, check [eligibility](journeys/plan-consent-read.md), [worker instructions](journeys/design-brief-read.md) and [revision reads](journeys/plan-preview-revision.md).

For mirrored issue recovery, verify [owner timestamps](journeys/tracker-owner-reads.md).

For PR file capture, check [ownership reads](journeys/coding-pr-file-owner.md).

For review routing on retries, follow [assignment policy](journeys/coding-assignment-policy.md).

For file preview stalls, follow [slow native open responsiveness](journeys/live-file-open-lag.md).
For repeated cleanup reads, check [worktree keep reasons](journeys/worktree-keep-reasons.md).
For a stalled open session lookup, check [Desktop archive isolation](journeys/archive-session-lookup.md).
For worktree cleanup stalls, check [slow workspace path resolution](journeys/work-cleanup-realpath.md).
For a worktree held by an inaccessible session path, check [the archive receipt](journeys/worktree-session-path-receipt.md).
For a slow in-use check, verify [cleanup responsiveness](journeys/cleanup-in-use.md).

For file preview metadata, follow [descriptor reads](journeys/live-file-stat.md).

For approval policy lookups, follow [approval checks](journeys/approval-policy-reads.md).

For unclaimed issue sweeps, follow [issue card reads](journeys/issue-card-reads.md).

For delivery receipts, check [message status](journeys/message-status-worker.md).
For manual merge notifications, follow [merge notice delivery](journeys/merge-notice-conversation.md).

For stalled pull requests, follow [sweep card reads](journeys/adrift-question-reads.md).

For coding actor placement, follow [Verify without a local project folder](journeys/coding-project-folders.md).

For queueing between adapters, follow [independent chat searches](journeys/search-family-queue.md).

For first and repeat searches, compare [cold vector reads](journeys/search-first-vectors.md).

For small groups spanning a large history, check [scattered messages](journeys/search-scattered.md).
For vector availability, check [semantic and keyword search](journeys/search-vector-availability.md).
For concurrent work searches, follow [sparse search families](journeys/work-search-sparse-families.md).

For final merge admission, follow [the repository policy recheck](journeys/coding-final-policy.md).

For slow snapshot counts, follow [removed prerequisites](journeys/snapshot-removed-todos.md).

For snapshot project links, follow [merged project redirects](journeys/snapshot-project-reads.md).

For unfiltered memory lists, check [agent memory pages](journeys/agent-memory-page.md).

For Space audit log filters and pagination, check [audit pages](journeys/audit-list.md).

For Space overview and list requests, check [task visibility](journeys/space-task-reads.md).

For session watcher reads, follow [model hold refreshes](journeys/watch-working.md).

For Neo's first message without a provider, check [the provider notice](journeys/neo-provider-notice.md).

For live working-list changes, follow [session events](journeys/working-events.md).

For external event history, check [delivery lookups](journeys/session-delivery-lookups.md).

For the snapshot working list, follow [active sessions](journeys/snapshot-working.md).

For missing dependencies, check [proposal planning](journeys/proposal-dependencies.md).
For retries with existing work, check [proposal rechecks](journeys/proposal-recheck.md).
For topic edits, check the [topic receipt](journeys/topic-receipt.md).

For retries after approval, check [proposal receipts](journeys/proposal-receipt.md).

For proposals with todos, check [approval before dispatch](journeys/proposal-todo-check.md).

For proposals without todos, check [matter title reads](journeys/matter-title-read.md).

For proposal buttons before a matter exists, follow [standalone cards in chat](journeys/standalone-chat.md).

For per-call server times, check [card answer logs](journeys/card-answer-logs.md) and [stage attribution](journeys/card-answer-stages.md).
For a card answered during a snapshot, check [wake reads](journeys/card-answer-wakes.md).

For a card answered during a todo sweep, check [concurrent answers](journeys/card-answer-sweep.md).

For a slow card answer, check [daemon recovery](journeys/question-answer-recovery.md) and [web refresh](journeys/question-answer-latency.md).

For proposal answers and their read-only cards, follow [proposal answers in chat](journeys/standalone-proposal-answer-records.md).

For shared pairing replies, check [setup and replay](journeys/pairing-setup-replies.md).

For pairing approvals, check [pending requests](journeys/pending-pair-list.md).
For daemon-to-daemon pairing on the web listener, check [Neo peer routes](journeys/neo-peer-web-server.md).

For the headless Relay sign-in command, check [device authorization](journeys/relay-device-login.md).
For desktop Relay sign-in and connection recovery, check [desktop Relay settings](journeys/relay-desktop-login.md).
For an address-paired phone adding Relay, check [device enrollment over HTTPS](journeys/relay-device-enrollment.md).
For the same enrollment through the CLI server, check [Relay enrollment through the CLI server](journeys/relay-enroll-cli-server.md).
For Relay sign-in polling at expiry, check [device code expiry](journeys/relay-device-login-expiry.md).
For a pairing invitation using the account issued at CLI sign-in, check [issue an invitation after sign-in](journeys/relay-device-login-invitation.md).

For host and origin checks, see [requests that would be refused](journeys/would-refuse-requests.md).

For local connection history, check [unpaired connections](journeys/unpaired-connections.md).

For the daily memory consolidation, check [memory consolidation](journeys/memory-consolidation-reads.md).

For the Space overview list, check [Space list](journeys/space-list-read.md).
For idle model routing reads, check [model routing preferences](journeys/model-routing-idle-reads.md).

For Neo returning to preferred models, check [preferred model return](journeys/preferred-model-return-reads.md).

For the long-horizon reminder scan, check [reminder scan](journeys/reminder-scan-reads.md).

For ensuring the reminder scan job, check [reminder scan enqueue](journeys/reminder-scan-enqueue.md).

For the idle Neo default session lookup, check [Neo default session](journeys/neo-default-session-idle-reads.md).
To find what still blocks the main thread under load, check [Main-thread load profile](journeys/main-thread-load-profile.md).
For the Neo pack default session lookup at idle, check [Neo pack session](journeys/neo-pack-session-idle-reads.md).
For the Neo memory review schedule session lookup, check [Neo memory review session](journeys/neo-memory-review-session-reads.md).

For private phone location on human turns, check [live location](journeys/live-location.md).

For the paired device list, check [device history](journeys/paired-device-list.md).
For pairing cleanup in settings and the CLI, run [device and request cleanup](journeys/device-pairing-cleanup.md).
For first authentication and expiry, run [pairing grant confirmation](journeys/pairing-grant-confirmation.md).

For finished work across a pairing, check [paired todo release](journeys/paired-todo-release.md).
For finished work on slow storage, check [todo release folder access](journeys/todo-release-folder-lag.md).

For older done and removed todos, check [bound worker release](journeys/older-bound-workers.md).

For a finished todo that has no session binding, check [unbound todo release](journeys/finished-todo-without-binding-archives-its-worker.md).

For notes sent during worker startup, check [paired follow-ups](journeys/paired-worker-follow-up.md).

For compaction before a new todo, check [paired worker compaction](journeys/paired-worker-compaction.md).

For a todo using a Git place from work.find, check [paired repository dispatch](journeys/paired-repository-place.md).

For starts in the same matter, check [paired worker selection](journeys/paired-matter-reuse.md).
For failed identity reads during worker reuse, check [retrying an assigned worker](journeys/worker-reuse-recovery.md).

For GitHub token status and removal, check [webhook registration counts](journeys/github-hook-count.md).

For a card a human message made unnecessary, check [the one-shot reminder](journeys/stale-card-reminder.md).
For a card waiting on a verdict file, check [current file evidence](journeys/current-file-evidence.md).

For the forced-check hook regression, see [driver health operation hook](journeys/driver-health-hook.md).

For the model judge on automatic starts, see [judged worker start](journeys/judged-worker-start.md).
For the saved thinking effort preference, see [effort preference](journeys/effort-preference.md).

For sends to idle Claude Desktop workers, see [standby delivery](journeys/claude-standby-delivery.md).

For removal of obsolete routing size fields, check [routing record fields](journeys/routing-record-fields.md).

For stable finalized speech, draft styling and corrections without replay, follow
[voice final prefix](journeys/voice-final-prefix.md).

For rendered Chinese and mixed-language voice drafts in Chromium and WebKit,
follow the [voice draft slant journey](journeys/voice-draft-slant.md).

For a draft cleared during a concurrent edit or send, check [draft clear races](journeys/session-draft-clear-race.md).

For investigation settlement, removal and attention, follow [investigation build follow-up](journeys/investigation-build-follow-up.md).
For findings implemented without a direct follow-up, check [implemented findings](journeys/implemented-findings.md).

For a todo whose start was refused or left uncertain, follow [refused start retry](journeys/todo-refused-start-retry.md).

For a follow-up queued for a todo that never starts, follow [the start window journey](journeys/worker-input-start-window.md).

For accepted messages after a workflow reset or an SDK startup timeout, check [worker delivery receipts](journeys/worker-delivery-recovery.md).

For several follow-ups queued to one busy Codex worker, check [batch delivery](journeys/codex-batch-follow-ups.md).

For a plan check on an implementation plan whose step PRs are still open, follow [the coverage rule journey](journeys/plan-check-coverage.md).

For a relay peer whose pairing target was denied or expired, follow [the refusal reasons journey](journeys/relay-refusal-reasons.md).
