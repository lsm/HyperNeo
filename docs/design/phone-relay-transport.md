# Phone apps over the e2e relay, as a connection option

Status: design, 2026-12-05, revised 2026-12-20 for the first-time journey.
Nothing here is built yet.

Today the iOS and Android apps reach the daemon through Tailscale Serve
([daemon security](daemon-security.md), section 3). They use these HTTP paths:

- `POST /pair` (code pairing, v1 QR) and `/pair2/*` (ticket pairing, v2 QR);
- one MessageHub WebSocket at `/ws` for text, live voice upload
  (`voice.stream.*`, [resume](../voice-stream-resume.md), [Opus](../voice-opus.md))
  and spoken replies (`neo.speech`, 24 kHz PCM in 3,840-byte chunks);
- `PUT /api/attachments/{sha256}` ([attachment upload](attachment-upload.md)) and
  `GET /api/sessions/{id}/messages/{id}/images/{n}`.

This design adds the signed end-to-end relay as a second way to connect, next
to the saved address (protocol v0: pinned
keys, `Noise_IKpsk2` pairing, `Noise_IK` sessions, at most 65,519 plaintext bytes
per Noise transport frame, encrypted notifications). Both ends dial out on TLS
443; the relay forwards ciphertext only between paired endpoints. The app
protocol inside is unchanged. Prerequisite: the relay protocol v0 spec and the
TypeScript and Swift SDKs are published publicly. Slice 2 adds the spec link and
pins the SDK versions here, so the framing, reconnect and push claims can be
checked against them.

Self-hosting users keep entering an address (Tailscale or any URL) or choose the
relay. A later product step runs the server side in the cloud for users with an
account, so they need neither; it is out of scope here.

## First-time journey

The goal is one QR, one pairing and a first message, with no step where the user
is stuck. Each step says what the user sees when it fails and what they can do.

1. **Desktop sign-in (optional).** Settings → Remote access → Sign in opens the
   browser (OAuth with PKCE). Success shows "Relay: connected". If the user
   closes the browser or the sign-in fails, the page shows "Not signed in" with
   the reason and a Retry button; pairing still works over an address. If the
   relay is unreachable after sign-in, the page shows "Relay: offline, retrying"
   and the last error. The Sign in button appears only on a page opened on the
   daemon's own computer, because the OAuth redirect returns to loopback; a page
   opened from elsewhere shows `hyperneo remote login` (device authorization)
   instead. Users without an account skip this step.
2. **One QR.** Settings → Pair a phone shows one QR that carries every path the
   daemon has: the address when the page is served over HTTPS (as today), and
   the relay fields while it is signed in. Under the QR the page lists both
   ("Address: https://… · Relay: on"). The daemon puts relay fields in a QR
   only for a loopback page, the local CLI or an HTTPS page, so its secrets
   never cross a LAN in cleartext. A signed-in daemon on `localhost` now gets a
   QR too, with the relay fields and the daemon's configured HTTPS origin if it
   has one; today's typed address and code stay below it under "Or pair by
   address", so a relay outage still has a way in. Without a QR (a plain HTTP
   LAN page, or not signed in and no HTTPS) the page keeps today's
   address-and-code steps and offers the fixes beside them: sign in to remote
   access, or open this page over HTTPS (Tailscale Serve) or on this computer.
3. **Scan and pair.** The app's own scanner reads the QR. Pairing runs over one
   path: the relay when the QR has it and the relay redeem succeeds, otherwise
   the address. The device it grants works over both paths (see Pairing), and
   the app saves the QR's address with it, so Automatic can use the address
   right away.
   - QR expired, used or cancelled: the phone first resumes any attempt it
     saved for this QR (a granted device stays recoverable for 24 hours, see
     Lost replies). Otherwise: "This code expired. Show a new one on the
     desktop, or run `hyperneo pair --qr`." The scanner stays open.
   - No path connects within 10 s: one screen lists each path and why it failed
     (for example "Address: can't reach this host. Is the phone on the same
     Wi-Fi or Tailscale?" and "Relay: the daemon is offline"), with Retry, Scan
     again and Pair by address. Retry reuses the same QR until it expires.
   - The path drops during enrollment, or a reply is lost: the phone shows
     Retry. Its claimant (v2 phone key, v1 request ID) is saved before the first
     request, so Retry resumes the same attempt on a path that can still carry
     it (see Lost replies). Scan again appears when the daemon answers that the
     attempt is refused or expired. When no path can carry it (for example a
     relay-only QR with the relay offline), the screen also offers Pair by
     address and says to clear this attempt first: Pair a phone on the
     desktop, or `hyperneo devices` on the daemon, shows Cancel for a pending
     request or Remove for an unconfirmed device (see Unconfirmed devices). If
     the phone already holds a credential, it also offers Add address, which
     finishes the same pairing over a verified HTTPS address; Start over then
     points to the issuer's normal Remove for that device.
   - Unknown QR version: "Update the app to pair with this daemon."
4. **Approval.** Unchanged rules ([v2 approval](pairing-v2-approval.md),
   [code flow](device-pairing-flow.md)); this design only says where to look.
   The first device needs none. For v2 the new phone shows "Waiting for
   approval on one of your paired phones" with its name; the request appears on
   every paired phone, which approves over `/pair2/*`, and the desktop's Pair a
   phone page says the same. For v1 the new phone shows its confirmation code;
   the desktop page says where it can be approved with that code: on this
   desktop when the terminal approval policy allows it, otherwise on a paired
   phone or browser, which uses the existing v1 hub operations (also over the
   relay). When no approver is available, the page names the recovery,
   `hyperneo devices reset-human`, then `hyperneo pair --qr` for a new QR
   (relay-only when no HTTPS address exists and remote access is connected) or
   `hyperneo pair` for a typed code. Denied or
   expired: the phone says so and offers Scan again; nothing is kept.
5. **First message.** The app opens the daemon's chat. The header shows the
   path in use ("via address" or "via relay"). When it drops, a banner says
   "Reconnecting…" and Automatic tries the other path.

**Adding the other path later.** A phone paired by address before the daemon
signed in needs no new scan: on its next connection the daemon issues it a relay
join credential over the authenticated hub (see Pairing), and in Automatic the
app adds the relay path; in Address only, Enable relay first asks to switch to
Automatic. The daemon issues hub joins only over HTTPS connections. On a plain
HTTP LAN address the settings offer Switch to HTTPS: the user types or picks
the HTTPS origin and confirms it matches the one shown by Remote access on
the daemon's own computer (a loopback page) or by `hyperneo remote status`; the phone checks its certificate, authenticates there with its
existing credential, and then gets the join. With no HTTPS origin, the screen says how to set one up (Tailscale
Serve); the plain address keeps working meanwhile. The daemon's settings show the relay state ("Relay: added", "Relay:
setting up" or the last error) and an Enable relay button that asks for a fresh
join over the current connection, so a failed or expired join is one tap away. A phone
adds or replaces its address in its daemon settings ("Add address"; in
Relay only it first asks to switch to Automatic): the daemon reports
over the authenticated relay the exact HTTPS origins it serves (for example its
Tailscale Serve URL), and the app sends its existing credential only over HTTPS,
with the usual certificate check, to one picked from that list, with no new
pairing. With none listed, the screen says how to set one up (Tailscale Serve)
and offers Refresh. While the relay is offline, Add address takes a typed HTTPS
origin instead, which the user confirms against the one shown on the daemon's
own computer or by `hyperneo remote status`, as for Switch to HTTPS.

## Choosing a path

Each daemon saved in the app has up to two paths, the address and the relay,
under one device credential. Its settings show both and a path setting:

- **Automatic** (default): connect over the path that last worked; if it fails,
  for any reason, or does not connect within 3 s, try the other, and keep
  whichever authenticates. A network change or return to the foreground starts
  over from the last working path. When neither works, the chat shows each
  path's error with Retry and a link to the daemon's settings. A refused `auth`
  on one path does not end the pairing while the other path authenticates.
- **Address only** or **Relay only**: never use the other path, so a relay test
  measures the relay alone. A failure shows the forced path's error and a
  shortcut back to Automatic.

Address-only phones without an account work as today.

## Shape

The daemon keeps one outbound relay socket. It is always endpoint E (shows the
QR); each phone is endpoint P. Each phone has at most one current Noise session.
A session carries two kinds of traffic:

- **Virtual `/ws` connection.** After inner auth, an object implementing
  `RuntimeSocket` (`lib/runtime-server/types.ts`) is passed to the same handlers
  from `createWebSocketHandlers` (`routes/setup-websocket.ts`) that the HTTP
  upgrade uses. `MessageHub`, `WebSocketServerTransport`, RPC handlers, voice and
  speech code do not change.
- **Tunnelled HTTP request.** One request to an allowlisted existing route
  handler, through a synthetic `Request`. Only the paths listed above are
  allowed. This keeps pairing, attachment and image semantics unchanged.

Two gates stay separate, as they are now:

- **Relay gate.** Only a pinned peer that completed the Noise handshake can send
  frames.
- **HyperNeo gate.** Synthetic requests use host `relay` and remote address
  `null`, so loopback trust never applies. After auth they carry
  `Authorization: Bearer <device credential>` and pass the existing
  `createUpgradeAuthenticator`. The device must also be the one bound to this
  relay peer (see Pairing). A stolen relay account alone cannot drive the daemon.

## Tunnel framing

The SDK's `seal()` splits plaintext into Noise frames but leaves message
boundaries to the caller. Each application message is:

```text
type (1 byte) | length (4 bytes, big-endian) = body bytes | body (UTF-8 JSON)
type 1 http        body = {id, method, path, contentType?, body?}
                   reply type 1 = {id, status, contentType?, body?}
type 2 auth        body = device credential; reply type 2 = {ok}, or {refused}
                   then close when the daemon conclusively rejects the
                   credential or binding; a transient failure closes with no
                   reply
type 3 hub         body = one MessageHub text message
type 4 http-media  same envelope as type 1, for photo bytes only
```

The byte stream is sealed in order. One message can span several Noise frames
and one frame can hold several messages. A message alone in one frame has at
most 65,514 body bytes. `http` bodies are base64, as the hub already does for
audio. `contentType` carries the upload's and the image's media type, which both
routes require.

The receiver reads the 5-byte header, then decides before buffering the body.
Pure decision, unit-tested over byte inputs:

`decideTunnelHeader(phase, direction, type, length) → { value } | { reason }`

- Unknown type, wrong direction, wrong phase or a length over the type's cap
  closes the session.
- Phase `unauthenticated` accepts `auth` and `http`; `authenticated` accepts
  `hub`, `http` and `http-media`.
- A second pure check, `admitTunnelRequest(phase, target, type, method, path)`,
  runs on the parsed envelope before any route handler. `target` is the
  daemon's own record of the join credential that created this peer's pin. It
  matches exact method and path patterns. Before auth, only a QR target may
  enroll, and only for its own ticket or code: `POST /pair`, or the
  `/pair2/bind`, `/pair2/status`, `/pair2/complete` and `/pair2/cancel` calls
  whose ticket or request belongs to that target, as `http`. A hub-issued pin
  sends only `auth`. After auth, the bound device may also call `/pair2/pending`,
  `/pair2/approve` and `/pair2/deny`, `GET /api/sessions/{id}/messages/{id}/images/{n}`
  as `http` and `PUT /api/attachments/{sha256}` as `http-media`. Anything else
  closes the session. The image reply is `http-media`; every other reply is
  `http`.

The header type alone sets the encoded cap. Route limits then apply to the
decoded body inside the route handlers, as today:

| Type         | Direction | Header cap (encoded) | Route limit after parsing (raw)   |
| ------------ | --------- | -------------------- | --------------------------------- |
| `auth`       | to daemon | 4 KiB                | none                              |
| `auth`       | to phone  | 64 B, before auth    | none                              |
| `http`       | both      | 16 KiB               | 4 KiB pairing (`readBoundedText`) |
| `http-media` | both      | 5 MiB + 4 KiB        | 3.75 MiB (`MAX_IMAGE_BYTES`)      |
| `hub`        | to daemon | 32 MiB               | 32 MiB (`MAX_MESSAGE_SIZE`)       |
| `hub`        | to phone  | 40 MiB               | 40 MiB (`sendCapped`)             |

**Buffering.** A session has at most one partial inbound message, bounded by its
header cap. Messages decoded from one frame are dispatched one at a time,
awaiting each handler, so `auth` always finishes before the next `hub` message.
Outbound, the virtual socket follows the `RuntimeSocket` send contract with
Bun's return values: `send` returns the byte count once the message is accepted
into the adapter's per-phone output queue, and `0` only after close, when
`readyState` is no longer 1. It never returns `-1` or `undefined`, so the hub
transport's own per-client queue stays empty for relay phones and every retained
byte is counted in one place. The relay link writes sealed frames round-robin
across phones, so one large reply cannot starve another phone.

**Aggregate bound.** One daemon-wide budget of 96 MiB counts, across all phones:
the partial inbound message, messages waiting for dispatch, and the output
queue, including `http` replies. The relay WebSocket is its own cap: the link
stops writing while its buffered amount is over 4 MiB, so it holds at most
4 MiB plus one 64 KiB frame, reserved out of the 96 MiB. Before a message is
accepted, admission checks the remaining budget. If it would not fit, the session
holding the most bytes is closed, its bytes are freed, and admission checks
again, repeating until the message fits or the sending session itself is closed.
A session is also closed when its partial inbound message is not completed
within 60 s or its output queue does not shrink for 30 s.

Tests: split headers and bodies, coalesced messages, lengths 0, 65,514, 65,515,
each limit and limit + 1, auth then hub in one frame, a disallowed path, a
3.75 MiB photo uploaded and displayed, three slow phones with full inbound and
output queues while the relay socket is at its cap, admission closing sessions
until a message fits, and a stalled phone that is closed while another keeps
working.

## Pairing

The supported enrollment is the **v2 ticket flow** (`/pair2/*`), the one the web
QR uses when `HYPERNEO_PAIRING_V2=on`. The code flow (`/pair`, used by `hyperneo pair` and the web fallback)
works through the same `http` type and is the enrollment when v2 is off, so its response, approval and
`requestId` retry semantics stay unchanged. Both QR formats add the relay v0
fields: relay host, E ID and keys, join credential ID, `r`, `p`. The phone scans
them in the app's own scanner, never through a URL scheme. Then:

1. P redeems the join credential and runs `IKpsk2` with the confirmation frame.
   E stores P's pin and activates. P verifies the signed active record against
   the E key from the QR and its own signed tuple before committing E's pin.
2. P opens an `IK` session and runs the existing flow over `http`: `bind`, then
   `status` polls, then `complete` (v2), or one `/pair` request (v1). First
   device, approval by a paired device and two-way confirmation rules are
   unchanged.
3. P stores the credential in Keychain or Keystore and sends `auth`.

If step 1 fails (relay unreachable, or the daemon not signed in), the phone
pairs over the address exactly as today. It keeps its saved join credential and
static key until an address grant retires the join or the daemon answers that
the join is no longer valid, so an ambiguous redeem can still resume.

**One pairing, both paths.** Pairing runs over one path, so each grant has
one claimant. The granted device credential is accepted over the address as
today and over the relay once the device is bound to a pin. A device paired over
the address gets its pin through a hub-issued join credential: on an
authenticated hub connection the daemon issues one, recorded against that
device, and the phone redeems it and goes straight to `auth`, with no enrollment
calls.

**Binding.** Over the relay, the tunnel passes the Noise-verified peer ID and
its join target to the pairing handlers as arguments, never from the request
body. The enrollment writes resolve the parsed ticket, code or request ID and
refuse it unless it belongs to that target and the peer's pin is still current;
deleting a pin closes its tunnel. `/pair2/status` checks the request
ID from its query the same way before returning any state. A grant over the
address (v2 `complete`, v1 `/pair`) retires the QR's join and deletes any pin it
created, so the relay is then added through a hub-issued join; a lost reply for
that grant is recovered over the address only. The desktop's
Cancel on a v1 QR expires the code and its join in one write. Both grant writes
(`completeRequest` for v2, code redemption for v1) record it on the new paired
device (one nullable column on the existing device row) in the same transaction
that grants it. A hub-issued join binds its pin to the device it was issued to,
in the redeem's transaction, after rechecking that the device is still paired.
If the device was bound to another pin, that write deletes the old pin and
queues its relay revoke and invalidates the join that created it, and the old
peer's sessions close after commit. Issuing a new hub join for a device
invalidates its earlier unused ones, and redeem rechecks that its join is
current.
Over the relay, code redemption accepts only `human` (phone) codes. `auth`
succeeds only when the credential's device is bound to the session's peer.

**Join credentials.** Each join credential records its target in the daemon:
the QR's ticket or code, or the device it was issued to. A QR join expires with
its ticket or code; a hub-issued join after 10 minutes. The deny, cancel,
revoke and human-device reset writes invalidate outstanding joins for their
target in the same transaction, and redeem rechecks the target inside its own
transaction. The daemon commits the verified peer, its target and, for a
hub-issued join, the device binding in that one write. The phone saves the join
credential and its static key before redeeming. After a restart or a lost
activation reply it redeems again with them; the same peer resumes its committed
redemption while its pin is current and the join and target stay valid (for a
hub-issued join, also while that pin is the device's current binding). Once E's pin is saved, it goes
on to step 2 (or `auth` for a hub-issued join).

**Unconfirmed devices.** When a grant's reply is lost and the phone cannot
reach the path that recovers it, the desktop's device list shows the grant as
"Not confirmed yet" with Remove, for grants from either path; a request not yet
granted shows Cancel. After Remove, the
page says a new pairing can start and shows a new QR, approved the usual way, or
today's typed address and code when no QR can be shown.
Only when the new pairing would need approval and no approver remains does it
name `hyperneo devices reset-human`. Without a browser, `hyperneo devices`
lists the same pending and unconfirmed entries and runs the same cancel or
remove writes, then `hyperneo pair --qr` shows a new QR, or `hyperneo pair` a
typed code.

**Enrollment failure.** If the daemon refuses the request or its retry (denied,
cancelled, or expired with no grant), the phone discards its pin and asks for a
new QR. A relay pin with no bound device after its join's expiry plus 10
minutes is deleted and its relay endpoint revoked.

**Lost replies.** A repeated v2 `bind` with the same ticket and phone key, while
the ticket is unexpired, returns the same request ID and bind nonce, so a lost
bind reply is retried rather than a dead end. The grant itself is recovered, not
repeated: the grant transaction records the new device and its claimant on
the request or code row (v2 request ID and phone key; v1 code and request ID).
The phone keeps its pin and retry state in Keychain or Keystore until
the device is confirmed, so a restart can retry on either usable path. For
v2 that is the signed `complete` body (request ID, phone key, and the signature
over request ID and bind nonce), saved before it is first sent; the nonce comes
only from the bind reply. For v1 it is the code and request ID. These recovery and
expiry rules apply only to tickets and codes the daemon issued for a
relay-capable QR, in both versions; other pairings keep today's behavior. A device is
confirmed by its first successful authentication on either path, checked
against its current credential hash (and, on the relay, its bound peer). Until then,
and for up to 24 hours after the grant whatever the code or ticket expiry, a
repeated v2 `complete` with a valid proof, or a repeated v1 `/pair` with the
same code and request ID, from the same claimant (over the relay, only from the
device's currently bound peer), while the device is still active, replaces
the device's credential hash and returns the new credential. Each retry carries
an attempt number the phone increments and saves before sending; the daemon
accepts only a number above the last one it accepted, so a delayed older retry
on another path cannot replace a newer credential, and the phone discards any
reply for an attempt older than the newest it sent. The phone keeps Retry and
its claimant until authentication confirms the device, and Retry first tries
`auth` with the credential it holds, so a lost reply to that first `auth` does
not strand it. While the attempt is unconfirmed, a refused `auth` leads to
grant recovery with the saved claimant, not to pairing again. The device and its
owner flag stay as granted. After 24 hours an unconfirmed
device is revoked through the normal revoke write, which also removes its pin.
Confirmation, credential replacement and expiry each check the unconfirmed state
in their own transaction, so only one of them wins. If it was the first device,
`hyperneo devices reset-human` reopens first-device pairing, as it does for a
lost phone today. Tests, for both versions and both paths: drop the bind
reply and retry before the ticket expires; let an ungranted attempt expire and
get Scan again; drop the grant reply, then retry at once, and once after both a
phone restart and the code or ticket expiry; and an unconfirmed grant revoked
at 24 hours.

**Approval from a relay-only phone.** An authenticated phone calls
`/pair2/pending`, `/pair2/approve` and `/pair2/deny` over `http`. The existing
`mayApprove` check applies unchanged because the synthetic request carries its
credential. Over the relay the pending reply lists, from an optional `after`
cursor, the oldest requests that fit the 16 KiB cap, measured on the encoded
envelope after JSON escaping and base64, plus the cursor for the next page. One
worst-case row is under 1 KiB encoded, so every page holds at least one request,
and the phone pages through all of them. Test: 20 bound requests with
80-character names of escaped control characters, the newest one reachable and
approved while the older ones stay pending.

**Revocation.** Both revoke writes, `pairing.device.revoke`
(`pairing-revoke-write.ts`) and the human-device reset (`resetHumanDevices`),
delete the device's pin and insert a relay-revoke retry row in their own
transaction. After commit, the `onDeviceRevoked` listener
(`lib/pairing/upgrade-auth.ts`) closes the live session. The relay link sends
pending revocations on every connect and deletes each row only when the relay
acknowledges it, so a restart before acknowledgement retries. Deleting the pin
is the enforcement boundary if the relay ignores revocation. Tests cover both
writes and a restart before acknowledgement.

**Daemon sign-in.** Desktop: Settings → Remote access uses OAuth with PKCE and a
loopback redirect. Headless: `hyperneo remote login` uses device authorization.
Endpoint private keys live in the data directory with mode 0600.

## Pipelines

- `relay.session.open`: `!handshakeComplete` halt → pin check (pure) → inner
  auth and peer binding gate (`result:auth`) → effect: replace any older virtual
  connection for this peer, recheck that the binding is still current, then
  register the new one.
- `relay.pair.redeem`: QR or hub-issued fields (pure validation) → redeem →
  `IKpsk2` → confirmation checks (pure, already in the SDK) → effect: one write
  that rechecks the target and saves the pin and, for a hub-issued join, binds
  it to its device → activate that committed pin. If the pin was removed before
  activation finished, the link queues another relay revoke for it.
- The socket loop, framing and reconnect timer stay imperative and consult pure
  functions.

## Live voice

Audio stays inside MessageHub and keeps its current RPCs. Live calls switch from
PCM16 to Opus upload in a separate earlier slice, measured on Tailscale alone, so
the relay comparison uses the same codec. Playback stays PCM.

| Direction      | Unit                                                   | Size per message | Rate                   |
| -------------- | ------------------------------------------------------ | ---------------- | ---------------------- |
| Phone → daemon | `voice.stream.chunk`, five 20 ms Opus packets, 24 kbps | ~0.6 KB JSON     | every 100 ms           |
| Daemon → phone | `neo.speech` audio event, 80 ms of 24 kHz PCM16        | ~5.2 KB JSON     | 64 KB/s while speaking |

**Budget.** Relay minus Tailscale, same phone, network, daemon, clips and
settings. All times are on the phone's clock, so no clock sync is needed:

- Hub RPC round trip: no more than +80 ms at p50 and +200 ms at p95.
- Phone sends `voice.stream.stop` → final transcript received: +150 ms at p95.
- Phone sends a Neo message → first spoken-reply audio actually playing: +100 ms
  at p95.
- Playback underruns over 200 ms during a 60-second reply: zero, with and
  without a large reply in flight.

**Measurement.** `scripts/relay-voice-latency.ts`, kept in the repo, drives a
test daemon (`NODE_ENV=test`, its own data directory, a fake ASR and TTS backend)
and collects timestamps a debug build of the app records at those points. Per
route and network it runs 300 `system.health` calls, 50 speech journeys from a
set of recorded clips streamed in real time, and 20 spoken replies of 60 seconds
while the phone loads a large session transcript (about 2 MiB). It prints sample
counts, p50, p95 and the longest gap per route, and exits non-zero on any breach.
Runs use real iPhone and Android devices on Wi-Fi and on cellular. Add priority
between hub messages only if the contention run fails.

## Reconnect

The phone always initiates `IK`. Only a side whose relay socket dropped redials
and answers a new challenge; the other side keeps its ready socket.

- **Phone socket lost:** the phone redials, authenticates, then runs `IK` and
  `auth`.
- **Daemon socket lost:** the daemon closes every virtual connection through the
  normal `close` path and redials. The phone keeps its socket, sees a
  `peer_offline` reply or a missed hub ping, and retries `IK` on that socket with
  `nextDelay` until the daemon is ready again.
- **Session ended on ready sockets** (close envelope, replacement, or the v0
  24-hour or 2^32-message limit): a new `IK` and `auth` on the same sockets.

When a new session from the same peer completes `IK`, the daemon discards the
old session's Noise keys. Before the new connection registers, it finishes the
old virtual connection's close: the transport unregisters it and any voice grace
starts.

Existing recovery does the rest: hub clients resubscribe, and a live stream calls
`voice.stream.resume` under the same device within 120 seconds, then resends its
retained Opus bytes (with length prefixes) from `receivedBytes` at absolute
offsets.

Pure delay: `nextDelay(attempt, cause, jitter) → ms`, with `jitter` in [-1, 1]
passed in. It returns 0 on foreground or network change, then 0.5, 1, 2, 4 … up
to 30 s, ±20%. `revoked`, `authentication_failed`, `pair_not_allowed` and an
explicit `{refused}` `auth` reply are terminal for the relay path: no
automatic retry. A close or timeout before any `auth` reply is retryable on a
fresh session. Pair again applies only after enrollment recovery has ended
(the device is confirmed, the 24-hour window closed, or the daemon answers that
the device was removed or revoked). In
Automatic the app uses the address and, once authenticated there, restores the
relay through a hub-issued join. In Relay only it shows the error with the
shortcut back to Automatic. When every saved path refuses the device (or the
relay is its only path), the app asks to pair again. When the relay refuses and
the saved address is unreachable, it shows Retry and Pair again.

## Push

Relay notifications (kind 4) need, per pair, a separate notification key from
pairing and APNs registration (`register_apns`). The daemon sends each iOS
notice with `wake = 1` and a positive `store_ttl`; without `wake` an offline
phone's notice is only queued. iOS moves to them in slice 8. The existing push
relay process stays for iOS until, on a real locked iPhone whose relay socket is
offline, a Neo reply is delivered, the notification opens the app, and the app
reconnects and resyncs. Phones on an address keep the existing push path.
Android keeps its current notification behavior until the relay node supports
FCM.

## Rollout

1. Ship the daemon relay link next to the address route. Both work.
2. Phones get the relay path under their existing pairing and pick a path
   automatically; Address only keeps today's behavior.
3. The relay is ready for general use when the measurement passes on both
   networks, photo send and image display work with Serve off, and iOS push
   passes its gate.

## Slices

Each slice is about 100–200 production lines and builds on its own.

| #   | Slice                                                                                                                          | Proof                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | iOS and Android: Opus for live calls over Tailscale; `relay-voice-latency.ts` with the Tailscale route                         | Script on Tailscale, both codecs                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 2   | Build: daemon relay link, framing, `decideTunnelHeader`, virtual socket. Not wired                                             | Unit tests; an integration test wires the link to a test hub, and a TS SDK phone endpoint reaches `system.health` through a local relay node                                                                                                                                                                                                                                                                                                                                               |
| 3   | Wire: remote-access sign-in, combined QR page, `relay.pair.redeem`, join targets, peer binding, grant claimant records, revoke | verify skill: sign-in and QR page states; a TS SDK phone pairs over the relay and over the address, approves, sends a photo; revoke, also during redeem, closes the session                                                                                                                                                                                                                                                                                                                |
| 4   | Hub-issued join, repeatable v2 `bind`, grant recovery and confirmation                                                         | Integration: an address-paired phone gains the relay; out-of-order grant replies, lost first `auth` reply, lost bind reply recovered while the ticket is valid, a new QR after an ungranted ticket expires, grant recovery after ticket expiry, lost activation reply before and after a grant, a stale hub join refused, lost address grant reply, rebinding a device to a new pin closes the old one and refuses the old peer's retry, overlapping retries on both paths, 24-hour expiry |
| 5   | iOS: relay transport, Automatic and forced paths, the journey's failure screens                                                | Simulator: journey steps 3–5 and each failure screen, both path orders, drop after redeem, an out-of-order grant reply, relay added later, Relay only and its repair                                                                                                                                                                                                                                                                                                                       |
| 6   | Android: the same over the Rust Noise core the Swift SDK builds                                                                | Emulator does the same                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 7   | Relay route in `relay-voice-latency.ts` and its verify journey                                                                 | Both routes measured on real phones, budget met                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 8   | iOS push through relay notifications                                                                                           | Locked iPhone, socket offline: delivered, opened, resynced                                                                                                                                                                                                                                                                                                                                                                                                                                 |

Not in scope: removing the address option, cloud-hosted daemons, the web app
over the relay, peer-to-peer, metadata padding, multi-region, Android relay push
(needs FCM in the relay node).
