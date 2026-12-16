# Computer use: HyperNeo sessions first (minimal)

Replaces the four-layer design in lsm/HyperNeo#10632. Scope: HyperNeo's own sessions only. Codex and Claude Code workers come later.

## Problem

A worker's desktop tool call never reaches a driver. The `desktop-mcp` proxy plans the call and then `dispatch` throws `driver_unavailable` (`packages/cli/src/desktop-mcp.ts`). The host app's control socket has `start`, `stop`, `status` and `resolve`, but no action that sends input (`desktop_drivers.rs`).

#10632 adds a keychain port key, a signed sidecar, per-call tokens and a two-phase audit, and it turns the feature off for any daemon the app did not spawn. A daemon run as a launchd service, a common setup, therefore never gets it.

## Why HyperNeo sessions make this small

A HyperNeo session already calls daemon operations in process: every session gets the `hyperneo-operations` MCP server unless `operationTools` is off (`query-options-builder.ts`). The daemon resolves the caller itself, so a session cannot claim to be another one. No proxy process and no new channel are needed.

## Design

1. **One daemon operation, `desktop.call {tool, args}`, in-process callers only.** Its policy admits only a caller with `source: 'mcp'`, a session, a role (a todo worker's own `universal_read` included) and no `principal`, which is what a session's in-process operations server produces (`agent-session.ts`). RPC callers and the session door (`session-door.ts`, which sets a principal and no role, and whose allowlist does not include `desktop.call`) are refused before any host request. The caller session comes from that identity, never from the input.
2. **One superpipe pipeline in the operation, daemon checks first:**
   - read facts: the caller's approved, unfinished todo bindings on open asks (`readDesktopTodos` / `desktopAllowed`). Prefer a doing todo; otherwise select the sole todo that has not turned desktop control off. The input schema comes from `tool-catalog.json`, so an unlisted tool or bad arguments fail validation and `operations.describe` lists every tool;
   - `decideDesktopCall(facts)`: a pure function that returns `send` or a refusal. It distinguishes a finished opted-in todo (`todo_not_active`) and multiple opted-in candidates with none doing (`todo_ambiguous`) from `desktop_not_enabled`. The host is not contacted on a refusal, so no owner dialog can open for a call the daemon would refuse;
   - edge: on `send`, one host `dispatch` request (below);
   - edge: write one audit row from the host's reply (todo, session, tool, app, class, decision, reason, dispatched, time).
3. **One host request, `dispatch {worker_id, work_dir, tool, args}`.** The control socket keeps its one-request, one-response framing. `dispatch` does in that single request what `resolve` does today (verify the target app, classify the action, check the stored grant, open the dialog when there is none), and only when all pass sends the call on the private driver channel. The channel is the worker's existing `Channel` in the host's slot map, selected by `worker_id`, which the daemon sets to the caller session; nothing in the daemon sends `start` today, so `dispatch` starts the slot itself when the worker has none, with the same code `start` runs (signature check, private home under `work_dir`, record). The daemon sends `work_dir` as the caller session's working directory. A slot ends through the existing `stop` (`stop-operation.ts`) or when the host exits. The reply carries the resolved app, class, decision, reason and whether input was sent. The host writes one log line per `dispatch`.

   As a discovery exception, `list_windows` without an app or pid lists windows without an app grant, keeping only windows of apps in the todo's approved scope. It still requires an approved desktop-control worker. A targeted listing requires the app grant.
4. **The host answers only the live daemon process.** On each control connection the host reads the peer PID (tokio `peer_cred`, `LOCAL_PEEREPID` on macOS) and accepts only:
   - the sidecar it spawned, while it still holds that child unreaped (a PID cannot be reused before it is reaped); or
   - for an attached daemon, the `pid` in `runtime.json`, read again on every connection, and only when that process started at or before the file's `startedAt` and at most 60 seconds earlier. A recycled PID starts later and is refused; a restarted daemon writes a new file.

   Every other process gets `not_daemon`. No key, prompt or signing step.
5. **The owner approves each app once,** through the dialog and grant store (`desktop_grants.rs`).

## Cut

- Keychain key, user-presence prompt, nonce handshake and revocation rules: replaced by the peer-PID check.
- The signed-sidecar prerequisite and "off for attached daemons".
- Per-call tokens: only the daemon connects, and the daemon is already trusted.
- The two-phase audit and the withheld reply.
- Any change to the `desktop-mcp` proxy. It stays as is until Codex and Claude Code workers are in scope.

## Limits

- A process running as the daemon, or one that rewrites `runtime.json` before the host attaches, can act as the daemon. A worker with its sandbox off runs as the user and can already do that. The worker sandbox closes it; this design does not.
- A grant covers all action classes for one verified app, across tasks.

## Two todos on one Mac

The host keeps an in-memory lease table, because it resolves each target and sends each action.

- One worker uses the desktop at a time. Workers line up in the order they first dispatch; the first holds the desktop until its todo is no longer among the live todos, it makes no call for three minutes, or it leaves the line. Each call checks the live todos it arrived with, so a call already waiting does not see the holder's todo end; the next worker gets the desktop on its next call, within about a minute. A worker leaves when it is stopped, when Stop or shutdown cannot confirm it, or when its turn is stopped while it waits; a stopped worker cannot rejoin. A waiting call returns `desktop_queued` after three call budgets from admission (about a minute) and keeps its place; a call that gets the desktop then has one more budget, so it stays inside the daemon's 105-second timeout. On a locked Mac the holder first retries the stop of unconfirmed workers, so one whose driver has exited no longer keeps Locked Use from it.
- Admitted workers share one Locked Use guardian per Mac. Wait for cover and unlock before joining. Each call, including a listing, takes the input lock and rechecks its own session membership before acting. Only admitted actions renew the two-minute timeout.
- An idle worker or one whose todo ends leaves independently. Relock on the last departure, timeout or explicit Stop of any participant. Human input, lost cover or an unconfirmed driver stop also halt handoffs. Refuse pending actions from the old session. Wait for confirmed release and existing recovery checks before retrying through admission. Other workers keep their places.
- Window reads and input require both `pid` and `window_id`. The host verifies ownership and leases only the process instance and native window ID. Listings, clipboard tools and launch take no window lease.
- A call waits for the lease until its call deadline, then gets `window_busy`; this is reached when the previous holder's input or unconfirmed stop still holds the window. The target is resolved again before dispatch.
- A lease belongs to a todo. Each dispatch carries its todo and the todos that may still use the desktop, so a finished todo's lease lapses at the next conflict, and a reused worker drops its previous todo's leases.
- While input may be running, a lease never lapses: it settles after the call, and Stop or a failed shutdown keeps it until the driver is confirmed gone. A settled lease lasts until the worker leaves its slot, the todo ends, or the process instance or window disappears.
- One host per Mac can serve desktop calls, even across data directories. After the worker slot and any window lease, take the input lock once for the entire dispatch, including reads, launch, preflight and any retry. A lock timeout returns `desktop_busy` before input. Cleanup defers busy records to a later sweep.
- Recheck cancellation, grants and window identity after waiting. For a supplied `ui_tree_revision`, repeat the last tree query for that window. Read again after a stale revision. Check focus before foreground typing and the hit point before foreground clicks. Never replay uncertain input.
- Before clearing or saving the clipboard, the same worker must have observed the current change count through `clipboard_status`, a copy or a clear. Workers can observe the same count independently. Retiring a worker discards its observation. Keep the idle and card checks.
- The host, not the model, picks the delivery mode: pointer and keyboard actions go in the background. Only when the Mac has had no keyboard or mouse input for 5 seconds may the host retry an action the driver refused in the background (it sent no input) once in the foreground. It never retries input that was already sent, nor a coordinate click whose point lies under another app's window, which the retry would raise the window above, and it replaces the driver's foreground advice with a missed-click hint. The driver sends a coordinate click as pointer events, and those raise a background Safari window, so the host avoids them: a click on a control presses it by element token, a click in a text field asks the driver to focus the field at that point, and a click within 24 points of a page control, but not on a control or in a field, presses that control by element token. A browser toolbar button that lists no press action raises the browser however it is clicked, so the host treats a click on it as a driver refusal. A deliberate click on plain page area near a control, such as a click to dismiss a popup or blur a field, therefore presses the control; that trade-off is accepted because workers miss far more often than they click empty space on purpose. If the driver cannot be confirmed stopped, the lock stays held until Stop confirms it.
- A driver leaves its worker slot through one host function, and only once its exit is confirmed. Otherwise the worker is marked unconfirmed: it gets no start or input, and keeps its leases and any foreground lock, until a Stop confirms the exit. Dispatch, Stop, start checks, start cleanup and app shutdown all use it.
- On restart, the host checks the saved driver records before opening its control socket. It retires each surviving driver after checking its PID, owner and start time. Each driver inherits the machine lock at launch. Even after a host crash, a different data directory cannot serve calls until the last driver exits.
- Under the input lock, `open_tab` records the creation time, process instance, random window name and first Chrome tab ID in `opened.json`. It leases only the uniquely identified new window. On conflict or uncertainty, read again before input.
- Cleanup skips live todos and any todo dispatched since the last sweep. It reserves the verified window without waiting, then closes only the recorded tab by PID, window name and tab ID in one event. A busy or ambiguous window stays open. Age never establishes ownership.

## Where it lives

- The mechanism is core: `packages/daemon/src/lib/desktop` (operation, pipeline, pure decision) and the desktop app (peer check, `dispatch`). A security boundary cannot sit in a pack, because packs can be turned off.
- A `computer-use` pack carries only Neo's guidance (see below). Sign-in, codes, forms and payment preferences stay in the delegation pack.

## Change

Two PRs:

1. Host: the peer-PID check on the control socket, and `dispatch` (start the slot if needed, resolve, grant check and send, in one request). It can be tested alone with a fixture driver and a fake peer.
2. Daemon: `desktop.call` with its in-process admission, one pipeline with `decideDesktopCall`, and the audit row.

## Neo guidance and the switch

### Problem

- Neo told a human to turn on desktop control in a settings page. No such switch exists.
  - Neo had called `desktop.call` itself, and only workers can call it.
  - `neo.todo.add` refuses a desktopControl todo with "turn it on from the todo on the Neo page".
- Workers on v0.60.2 got `target_unverified` because nothing told them every call needs `pid`. #11165 fixes this on dev.
- The global preference `core.desktopControl` already exists, with two values: "allow for tasks that need it" and "manual approval per task". It is asked once on a card and never shown again.
- Neo can use the computer three ways and has no rule for choosing:
  - native desktop control through a local worker;
  - a Codex or Claude Desktop worker with its own computer use;
  - the life-admin pack's Chrome DevTools connection, which reaches page content only.

### Design

Two facts stay apart: whether desktop control may be used, and whether Neo asks first. It may always be used once the human allows it. `core.desktopControl` only decides whether Neo asks.

1. **The `computer-use` pack holds the Neo guidance.** It is `alwaysEnabled`, as delegation is, and only text: core keeps the operations, the opt-in rule, the preference and the admission gate.
   - Only a worker can call `desktop.call`.
   - Preference true: add the todo on a local worker with `named.desktopControl: true`.
   - Otherwise: add the todo with desktopControl omitted, then send the `desktop_control` card with that todoId and the app.
   - Use native desktop control for every computer step, browsers included.
   - `desktop_app_not_connected`: ask the human to open HyperNeo Desktop. `desktop_permissions_required`: the app opened its permissions guide; wait.
2. **One card per todo, three answers**: "Yes, and don't ask again" allows this todo and sets the preference true; "Only this task" allows this todo; "No" leaves it off so Neo takes another route or hands the step to the human. The daemon applies the answer, the todo opt-in and the preference in one transaction, so every client and the API behave the same. The separate ask-once preference card goes away.
3. **One switch on the Desktop control panel.** It reads and writes `core.desktopControl`: on = don't ask, off = ask per todo.

### Not in scope

- No new preference, table or column. No change to the worker-side opt-in rule.

### PRs

1. The `computer-use` pack, and refusal text that says what to do.
2. The three-answer card and the panel switch.
3. Point the life-admin pack at this pack; #11146 already moved it off Chrome DevTools.
