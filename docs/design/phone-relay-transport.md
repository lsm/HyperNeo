# Phone apps over the e2e relay, without a VPN

Status: design, 2026-12-05. Nothing here is built yet.

Today the iOS and Android apps reach the daemon through Tailscale Serve
([daemon security](daemon-security.md), section 3). They use these HTTP paths:

- `POST /pair` (code pairing, v1 QR) and `/pair2/*` (ticket pairing, v2 QR);
- one MessageHub WebSocket at `/ws` for text, live voice upload
  (`voice.stream.*`, [resume](../voice-stream-resume.md), [Opus](../voice-opus.md))
  and spoken replies (`neo.speech`, 24 kHz PCM in 3,840-byte chunks);
- `PUT /api/attachments/{sha256}` ([attachment upload](attachment-upload.md)) and
  `GET /api/sessions/{id}/messages/{id}/images/{n}`.

This design swaps the route for the signed end-to-end relay (protocol v0: pinned
keys, `Noise_IKpsk2` pairing, `Noise_IK` sessions, at most 65,519 plaintext bytes
per Noise transport frame, encrypted notifications). Both ends dial out on TLS
443; the relay forwards ciphertext only between paired endpoints. The app
protocol inside is unchanged. Prerequisite: the relay protocol v0 spec and the
TypeScript and Swift SDKs are published publicly. Slice 2 adds the spec link and
pins the SDK versions here, so the framing, reconnect and push claims can be
checked against them.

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
type 1 http      body = {id, method, path, body?}; reply type 1 = {id, status, body}
type 2 auth      body = device credential; reply type 2 = {ok} or session close
type 3 hub       body = one MessageHub text message
```

The byte stream is sealed in order. One message can span several Noise frames
and one frame can hold several messages. A message alone in one frame has at
most 65,514 body bytes. `http` bodies carry attachment bytes as base64, as the
hub already does for audio.

The receiver reads the 5-byte header, then decides before buffering the body.
Pure decision, unit-tested over byte inputs:

`decideTunnelHeader(phase, direction, type, length) → { value } | { reason }`

- Unknown type, wrong phase or a length over the limit closes the session.
- Phase `unauthenticated` accepts `http` to `/pair` and `/pair2/*` only (bodies
  ≤ 4 KiB, the existing `readBoundedText` cap) and `auth` (≤ 4 KiB).
- Phase `authenticated` accepts `hub` and `http` to every allowlisted path.
- Limits keep today's directions: hub to the daemon ≤ 32 MiB (`MAX_MESSAGE_SIZE`),
  hub to the phone ≤ 40 MiB (`DEFAULT_MAX_OUTBOUND_MESSAGE_SIZE`, already enforced
  by `sendCapped`), attachment `http` ≤ 5 MiB (3.75 MiB raw as base64 plus JSON).

**Buffering.** A session has at most one partial inbound message, bounded by its
declared length. Messages decoded from one frame are dispatched one at a time,
awaiting each handler, so `auth` always finishes before the next `hub` message.
Outbound, the virtual socket follows the `RuntimeSocket` send contract the
transport already handles, with Bun's return values: `send` returns the byte
count when the frame is sealed and handed to the relay link, `-1` when it is
queued above a per-phone high-water mark of unsent sealed bytes, and `0` only
after close, when `readyState` is no longer 1. The adapter calls the handlers'
`drain` once unsent bytes fall below a low-water mark. It never returns
`undefined`. The transport's existing per-client queue (1,000 messages,
32 MiB) then bounds memory, and overflow closes that phone's session. The relay
link writes sealed frames round-robin across phones and pauses while the relay
WebSocket's buffered amount is above its own high-water mark, so one large
reply cannot starve another phone.

Tests: split headers and bodies, coalesced messages, lengths 0, 65,514, 65,515,
each limit and limit + 1, auth then hub in one frame, and a slow phone whose
queue overflows and is cleaned up while another phone keeps working.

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

**Binding.** At step 2's success the daemon records the relay peer ID on the new
paired device (one nullable column on the existing device row) in the same
transaction that grants it. `auth` succeeds only when the credential's device is
bound to the session's peer.

**Enrollment failure.** If enrollment is denied, expires, or the phone loses the
credential reply (a repeated v2 `complete` returns `used`), the phone discards
its pin and asks for a new QR. A relay pin with no bound device after the
ticket's expiry plus 10 minutes is deleted and its relay endpoint revoked.

**Approval from a relay-only phone.** An authenticated phone calls
`/pair2/pending`, `/pair2/approve` and `/pair2/deny` over `http`. The existing
`mayApprove` check applies unchanged because the synthetic request carries its
credential.

**Revocation.** `onDeviceRevoked` (`lib/pairing/upgrade-auth.ts`) first deletes the
device's pin and closes its session, in the same local transaction as the
revocation, so it survives restart. It then revokes the relay endpoint and
retries that on the next relay connection until acknowledged. Deleting the pin
is the enforcement boundary if the relay ignores revocation.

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

Two cases, both started by the phone, which always initiates `IK`:

- **Relay socket lost** (either side): new socket, new challenge, then a new `IK`
  and a new `auth`.
- **Session ended on a ready socket** (peer close envelope, replacement, or the
  v0 24-hour or 2^32-message limit): a new `IK` and `auth` on the same socket.

The phone treats as session loss: a relay `peer_offline` reply, a close envelope,
its own socket closing, or a missed hub ping. When the daemon's relay socket
drops it closes every virtual connection through the normal `close` path. When a
new session from the same peer passes auth, the daemon closes the old virtual
connection first, which unregisters it and starts any voice grace, then registers
the new one.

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
pairing, APNs registration (`register_apns`) and a positive `store_ttl` for an
offline phone. iOS moves to them in slice 7. The existing push relay process
stays for iOS until, on a real locked iPhone, a Neo reply is delivered, the
notification opens the app, and the app reconnects and resyncs. Android keeps its
current behavior until the relay node supports FCM.

## Cutover

1. Ship the daemon relay link next to Tailscale. Both routes work.
2. Phones pair again with the new QR. A phone with a relay pin uses only the relay.
3. The measurement passes on both networks. Photo send and image display work
   with Serve off. iOS push passes its gate.
4. Roll back once on purpose: Serve on, rescan the old QR, the same app build
   reconnects. App builds keep accepting the old QR and URL until step 5.
5. Remove only phone access: the Serve setup guidance and the apps' saved-URL
   field. The daemon stays on loopback.

## Slices

Each slice is about 100–200 production lines and builds on its own.

| #   | Slice                                                                               | Proof                                                                                  |
| --- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 1   | iOS and Android: Opus for live calls over Tailscale                                 | Latency script on Tailscale, both codecs                                               |
| 2   | Build: daemon relay link, framing, `decideTunnelHeader`, virtual socket. Not wired  | Unit tests; a TS SDK phone endpoint reaches `system.health` through a local relay node |
| 3   | Wire: remote-access sign-in, combined QR, `relay.pair.redeem`, peer binding, revoke | verify skill: pair, approve from a relay phone, chat, photo, revoke closes the session |
| 4   | iOS: relay transport behind the hub client and HTTP calls                           | Simulator pairs from an injected QR, voice round trip, photo send                      |
| 5   | Android: the same transport over the Rust Noise core the Swift SDK builds           | Emulator does the same                                                                 |
| 6   | `relay-voice-latency.ts` and its verify journey                                     | Both routes measured on real phones, budget met                                        |
| 7   | iOS push through relay notifications                                                | Locked iPhone: delivered, opened, reconnected, resynced                                |
| 8   | Delete: phone Serve guidance and the saved-URL field, after the rollback check      | Phones work with Tailscale off                                                         |

Not in scope: the web app over the relay, peer-to-peer, metadata padding,
multi-region, Android relay push (needs FCM in the relay node).
