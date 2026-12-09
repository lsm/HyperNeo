# Phone apps over the e2e relay, as a connection option

Status: design, 2026-12-05. Nothing here is built yet.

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

## Choosing a connection

Each daemon saved in the app has one connection kind, shown and changeable in
that daemon's settings:

- **Address** (today's behavior, unchanged): a URL the user types or scans, over
  Tailscale or any reachable host.
- **Relay**: available once the phone has a relay pin for that daemon.

The daemon's QR carries the relay fields only while it is signed in to remote
access. Scanning a QR with both an address and relay fields asks once which to
use. Switching an address-paired daemon to relay scans a relay QR, which pairs a
new device over the relay; the old device can then be revoked. Switching back to
address needs that daemon's address device, or a new address pairing. The app
never falls back from one kind to the other on its own, so a relay test measures
the relay alone.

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
type 2 auth        body = device credential; reply type 2 = {ok} or session close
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
- A second pure check, `admitTunnelRequest(phase, type, method, path)`, runs on
  the parsed envelope before any route handler. It matches exact method and
  path patterns: before auth only `POST /pair` and the `/pair2/*` methods that
  route serves, as `http`; after auth also
  `GET /api/sessions/{id}/messages/{id}/images/{n}` as `http` and
  `PUT /api/attachments/{sha256}` as `http-media`. Anything else closes the
  session. The image reply is `http-media`; every other reply is `http`.

The header type alone sets the encoded cap. Route limits then apply to the
decoded body inside the route handlers, as today:

| Type         | Direction | Header cap (encoded) | Route limit after parsing (raw)   |
| ------------ | --------- | -------------------- | --------------------------------- |
| `auth`       | to daemon | 4 KiB                | none                              |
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

**Binding.** The tunnel passes the Noise-verified peer ID to the grant write as
an argument, never from the request body. Both grant writes (`completeRequest`
for v2, code redemption for v1) record it on the new paired device (one nullable
column on the existing device row) in the same transaction that grants it. Over
the relay, code redemption accepts only `human` (phone) codes. `auth` succeeds
only when the credential's device is bound to the session's peer.

**Enrollment failure.** If the daemon refuses the request or its retry (denied,
or expired with no grant), the phone discards its pin and asks for a new QR. A relay pin with no bound device after the
ticket's expiry plus 10 minutes is deleted and its relay endpoint revoked.

**Lost credential reply.** The grant is recovered, not repeated. The phone keeps
its pin and retry state in Keychain or Keystore until its first successful
`auth`, so a restart can retry. For v2 that is the signed `complete` body
(request ID, phone key, and the signature over request ID and bind nonce),
saved before it is first sent; the nonce comes only from the bind reply. For v1
it is the code and request ID. Until that first `auth`, and for up to 24 hours after the grant whatever
the code or ticket expiry, a repeated v2 `complete` with a valid proof, or a
repeated v1 `/pair` with the same code, from the same bound peer replaces the
device's credential hash and returns the new credential. The device and its
owner flag stay as granted. After 24 hours an unconfirmed device is revoked
through the normal revoke write, which also removes its pin. If it was the first
device, `hyperneo devices reset-human` reopens first-device pairing, as it does
for a lost phone today. Tests, for both versions: drop the reply right after the
grant commits, then retry at once, and once after both a phone restart and the
code or ticket expiry; and an unconfirmed grant revoked at 24 hours.

**Approval from a relay-only phone.** An authenticated phone calls
`/pair2/pending`, `/pair2/approve` and `/pair2/deny` over `http`. The existing
`mayApprove` check applies unchanged because the synthetic request carries its
credential. Over the relay the pending reply lists the oldest requests that fit
the 16 KiB cap, measured on the encoded envelope after JSON escaping and base64.
One worst-case row is under 1 KiB encoded, so every page holds at least one
request. The phone approves or denies them and asks again. Test: 20 bound
requests with 80-character names of escaped control characters.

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
  connection for this peer, then register the new one.
- `relay.pair.redeem`: QR fields (pure validation) → redeem → `IKpsk2` →
  confirmation checks (pure, already in the SDK) → effects: save the pin, activate.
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
to 30 s, ±20%. `revoked`, `authentication_failed`, `pair_not_allowed` and a
refused `auth` are terminal: no automatic retry, the app asks to pair again.

## Push

Relay notifications (kind 4) need, per pair, a separate notification key from
pairing and APNs registration (`register_apns`). The daemon sends each iOS
notice with `wake = 1` and a positive `store_ttl`; without `wake` an offline
phone's notice is only queued. iOS moves to them in slice 7. The existing push
relay process stays for iOS until, on a real locked iPhone whose relay socket is
offline, a Neo reply is delivered, the notification opens the app, and the app
reconnects and resyncs. Phones on an address keep the existing push path.
Android keeps its current notification behavior until the relay node supports
FCM.

## Rollout

1. Ship the daemon relay link next to the address route. Both work.
2. A phone chooses relay per daemon. Address-connected phones see no change.
3. The relay is ready for general use when the measurement passes on both
   networks, photo send and image display work with Serve off, and iOS push
   passes its gate.

## Slices

Each slice is about 100–200 production lines and builds on its own.

| #   | Slice                                                                               | Proof                                                                                  |
| --- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 1   | iOS and Android: Opus for live calls over Tailscale                                 | Latency script on Tailscale, both codecs                                               |
| 2   | Build: daemon relay link, framing, `decideTunnelHeader`, virtual socket. Not wired  | Unit tests; a TS SDK phone endpoint reaches `system.health` through a local relay node |
| 3   | Wire: remote-access sign-in, combined QR, `relay.pair.redeem`, peer binding, revoke | verify skill: pair, approve from a relay phone, chat, photo, revoke closes the session |
| 4   | iOS: relay transport and the per-daemon connection choice                           | Simulator pairs from an injected QR, voice round trip, photo send, switch to address   |
| 5   | Android: the same transport over the Rust Noise core the Swift SDK builds           | Emulator does the same                                                                 |
| 6   | `relay-voice-latency.ts` and its verify journey                                     | Both routes measured on real phones, budget met                                        |
| 7   | iOS push through relay notifications                                                | Locked iPhone, socket offline: delivered, opened, resynced                             |

Not in scope: removing the address option, cloud-hosted daemons, the web app
over the relay, peer-to-peer, metadata padding, multi-region, Android relay push
(needs FCM in the relay node).
