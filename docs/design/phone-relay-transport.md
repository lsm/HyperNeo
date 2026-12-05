# Phone apps over the e2e relay, without a VPN

Status: design, 2026-12-05. Nothing here is built yet.

Today the iOS and Android apps reach the daemon through Tailscale Serve
([daemon security](daemon-security.md), section 3) on two paths: `POST /pair`
once, then one MessageHub WebSocket at `/ws` for text, live voice upload
(`voice.stream.*`, [resume](../voice-stream-resume.md), [Opus](../voice-opus.md))
and spoken replies (`neo.speech`, 24 kHz PCM in 3,840-byte chunks).

This design swaps the route for the signed end-to-end relay (protocol v0: pinned
keys, `Noise_IKpsk2` pairing, `Noise_IK` sessions, 65,535-byte Noise messages,
encrypted notifications). Both ends dial out on TLS 443; the relay forwards
ciphertext only between paired endpoints. The app protocol inside is unchanged.
Prerequisite: the relay TypeScript and Swift SDKs are published publicly.

## Shape

The daemon keeps one outbound relay socket. Each paired phone gets one Noise
session. Each session that passes inner auth becomes a **virtual `/ws`
connection**: an object implementing `RuntimeSocket`
(`lib/runtime-server/types.ts`) passed to the same handlers from
`createWebSocketHandlers` (`routes/setup-websocket.ts`) that the HTTP upgrade uses. `send(text)` seals frames; received
frames call `message`. `MessageHub`, `WebSocketServerTransport`, RPC handlers,
voice and speech code do not change.

Two gates stay separate, as they are now:

- **Relay gate.** Only a pinned peer that completed the Noise handshake can send frames.
- **HyperNeo gate.** The first frame carries the device credential. The daemon
  checks it with the existing `createUpgradeAuthenticator`, through a synthetic
  `Request` with `Authorization: Bearer`, with host `relay` and remote address
  `null`, so loopback trust never applies. On failure the session closes. A
  stolen relay account alone cannot drive the daemon.

## Tunnel framing

The SDK's `seal()` splits plaintext into Noise frames but leaves message
boundaries to the caller. Each application message is:

```text
type (1 byte) | length (4 bytes, big-endian) | body
type 1 pair   body = the existing POST /pair JSON; reply is the same JSON response
type 2 auth   body = device credential (UTF-8); reply type 2 = {ok} or close
type 3 hub    body = one MessageHub JSON text message
```

The message stream is concatenated and sealed in order. One message can span
several Noise frames, and one frame can hold several small messages. A
reassembled message over the existing 32 MiB `MAX_MESSAGE_SIZE` closes the session. MessageHub already
relies on in-order delivery, so messages are never interleaved.

Pure decision, unit-tested over byte inputs:
`decideTunnelMessage(phase, type, body) → { value: pair | auth | hub } | { reason }`,
where `phase` is `unauthenticated | authenticated`. Before auth only `pair` and
`auth` are allowed. After auth only `hub` is allowed.

## Pairing

One QR does both pairings. The existing pairing QR (`cli/src/pair-qr.ts`,
`PairPhoneFlow.tsx`) adds the relay v0 fields: relay host, daemon endpoint ID
and keys, join credential ID, `r`, `p`. The phone scans it in the app's own
scanner, never through a URL scheme. Then:

1. The phone redeems the join credential and runs `IKpsk2` with the confirmation frame.
   The daemon pins the phone and activates the pair.
2. The phone opens an `IK` session and sends `pair` with the HyperNeo code from the QR.
   The daemon calls the existing pair handler. The rules for first device,
   approval by a paired device and two-way confirmation stay the same.
3. The phone stores the credential in Keychain or Keystore and sends `auth`.

The daemon side signs in to the relay once (Settings → Remote access, or
`hyperneo remote login` through device authorization). Its endpoint private
keys live in the data directory with mode 0600.

Revocation: `onDeviceRevoked` (`pairing/upgrade-auth.ts`) also deletes that
phone's relay pin, revokes the relay endpoint and closes its session. Only
deleting the pin protects against a relay that ignores revocation.

## Pipelines

- `relay.session.open`: `!handshakeComplete` halt → pin check (pure) → inner auth gate
  (`result:auth`) → effect: register the virtual connection.
- `relay.pair.redeem`: QR fields (pure validation) → redeem → `IKpsk2` → confirmation
  checks (pure, already in the SDK) → effects: save the pin, activate.
- The socket loop and reconnect timer stay imperative and consult pure functions.

## Live voice

Audio stays inside MessageHub and keeps its current RPCs. The only client change is
to send Opus instead of PCM16 for live calls. The daemon already accepts it.

| Direction      | Unit                                                   | Size per message | Rate                   |
| -------------- | ------------------------------------------------------ | ---------------- | ---------------------- |
| Phone → daemon | `voice.stream.chunk`, five 20 ms Opus packets, 24 kbps | ~0.6 KB JSON     | every 100 ms           |
| Daemon → phone | `neo.speech` audio event, 80 ms of 24 kHz PCM16        | ~5.2 KB JSON     | 64 KB/s while speaking |

Each fits one Noise frame; chunking matters only for large hub replies, which
delay audio queued behind them. The measurement covers that case; add priority
only if it fails.

**Budget.** Relay minus Tailscale, on the same phone, network and daemon:

- Hub RPC round trip: no more than +80 ms at p50 and +200 ms at p95.
- End of speech to final `voice.stream.text`: no more than +150 ms at p95.
- `voice.tts.first_chunk_sent` to the first audio played: no more than +100 ms at p95.
- Audio gaps over 200 ms during a 60-second reply: zero.

**Measurement.** `scripts/relay-voice-latency.ts`, kept in the repo, drives a
test daemon (`NODE_ENV=test`, its own data directory) through both routes. It
runs 300 `system.health` calls, a recorded 30-second Opus clip streamed in real
time, a fake TTS backend producing 60 seconds of speech, and one 2 MiB hub
reply while speaking, then prints p50, p95 and maximum gap per route and an exit
code. Before cutover, also run it from a real phone on Wi-Fi and on cellular.

## Reconnect

The phone and the daemon each run one pure function:
`nextDelay(attempt, cause) → ms`. It returns 0 on foreground or network change,
then 0.5, 1, 2, 4 … up to 30 s with ±20% jitter. `peer_offline` uses the same
backoff. Each reconnect gets a new challenge, a new `IK` handshake and a new
`auth`, as the relay protocol requires. When the daemon's relay socket drops,
it closes every virtual connection through the normal `close` path.

Existing recovery does the rest: hub clients resubscribe, and a live voice
stream calls `voice.stream.resume` within its 120-second grace and resends from
`receivedBytes`. The 24-hour and 2^32-message session limits are planned
reconnects on the same path. In the background, the daemon wakes the phone with
relay notifications (kind 4, `wake = 1`) where the separate push relay process
is used today; that process and the user's own APNs key retire.

## Cutover

1. Ship the daemon relay link next to Tailscale. Both routes work.
2. Phones pair again with the new QR. A phone with a relay pin uses only the relay.
3. The measurement passes on both networks, and push arrives through the relay.
4. Remove Tailscale Serve and its Allowed hosts entry. The daemon stays on loopback.
   The phone apps drop the saved-URL field. To roll back, run Serve again and
   rescan the old QR.

## Slices

Each slice is about 100–200 production lines and builds on its own.

| #   | Slice                                                                                 | Proof                                                                                  |
| --- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 1   | Build: daemon relay link, framing, `decideTunnelMessage`, virtual socket. Not wired   | Unit tests; a TS SDK phone endpoint reaches `system.health` through a local relay node |
| 2   | Wire: remote-access sign-in, combined QR, `relay.pair.redeem`, revoke removes the pin | verify skill: pair, chat, revoke closes the session                                    |
| 3   | iOS: relay transport behind the hub client; Opus for live calls                       | Simulator pairs from an injected QR and completes a voice round trip                   |
| 4   | Android: the same transport over the Rust Noise core the Swift SDK builds             | Emulator does the same round trip                                                      |
| 5   | `relay-voice-latency.ts` and its verify journey                                       | Both routes measured, budget met                                                       |
| 6   | Push through relay notifications                                                      | Locked phone wakes on a Neo reply                                                      |
| 7   | Delete: Tailscale guidance and Serve setup                                            | Phones work with Tailscale off                                                         |

Not in scope: the web app over the relay, peer-to-peer, metadata padding,
multi-region. Android push needs FCM in the relay node (a relay slice); until
then Android reconnects only in the foreground.
