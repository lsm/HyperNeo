# Multi-device live voice

## Goal

With live voice open on two or more of the human's devices at once, every
microphone can speak, every device plays every spoken reply, and no device is
stopped when another joins.

One measurable result: two simulators in one live-voice session each send an
utterance, and the daemon records `played` for the same reply on both clients
from one synthesis, with neither microphone stopped.

## What already holds on `dev`

The single-owner listener is gone. The remaining gaps are small.

- Listeners are keyed by client, not by daemon. `listen` with `enabled: true`
  stops only the same client's earlier registration
  (`packages/daemon/src/lib/neo/speech.ts:482-495`).
- A reply targets every listener of its session
  (`speech.ts:519-523`), is synthesized once and streamed to all audio
  recipients (`speech.ts:572-577`, `speech-audio.ts:242-256`).
- Receipts are per reply and per client (`speech.ts:417-458`). Closing one
  device cancels only its own receipt, and synthesis stops only when no
  recipient remains (`speech.ts:460-468`, `speech-audio.ts:371-373`).
- `[listening: yes]` means at least one listener for that session
  (`speech.ts:333-335`). It changes only when the first listener joins or the
  last one leaves (`speech.ts:356-362`).
- Microphone streams are per client, up to eight
  (`rpc-handlers/voice-handlers.ts:111`, `:222-292`). Two devices can already
  stream at once.
- The takeover stop reason no longer exists: `stop` carries only `sessionId`
  (`operations/client-event-schemas.ts:15-18`). The shelved iOS takeover change
  stays shelved.

## Gaps this design closes

1. The reply voice is whichever listener registered first
   (`speech.ts:575`, `audio[0].voice`). Devices with different saved voices get
   an arbitrary one, and Android always sends `vivian`.
2. Two microphones in one room both hear the human. Each sends its own
   live-voice message, so Neo gets the same utterance twice.
3. A device that is mid-utterance holds its copy of the reply until its
   speaker pauses. Its microphone can then capture another device's playback
   and send Neo's own reply back as a human turn.
4. Android does not mark its live-voice sends as `live_voice`, so the daemon
   cannot tell them apart from dictation.

## Design

### 1. Daemon listeners and playback

Keep the per-client listener map and per-client receipts unchanged. The only
daemon change in this area is gap 1: the voice choice.

Add one pure function in `speech.ts`:

```text
replyVoice(listenerVoices, configuredVoice) ->
  the shared voice when every listener that sent one agrees,
  else configuredVoice when set,
  else undefined (the backend default)
```

`dispatch` passes its result to `audio.start` instead of `audio[0].voice`.
Previews keep using the requesting device's own voice, since only that device
hears them.

### 2. Overlapping speech from several devices

Each device stays half-duplex, as today: its microphone is closed while it
plays a reply. iOS does this in `VoiceConversation.listen` and `tick`. Android
does it in `LiveVoiceSession` through `liveVoiceAction`.

Turn rules:

- One utterance from one device is one turn. Devices end utterances on their
  own pause detection, as today.
- Order is the daemon's arrival order at `neo.message.send`
  (`neo/intake.ts:573`). Neo's session queue already serializes turns.
- The text used is the device's own transcript. Nothing is merged across
  devices.

Add one pure gate to `neo.message.send`, after the input is resolved and
before `persistNeoIntake` (`intake.ts:681-698`). It runs only for
`inputMode: 'live_voice'`:

```text
liveVoiceRepeat(text, clientId, now, recent) -> messageId | null
  recent = the last live-voice turns of this conversation from other clients
           within 6 s, plus the session's reply texts spoken within 10 s
  repeat when normalized texts match: one contains the other, or their
  character-bigram overlap is at least 0.8
```

- A repeat of another device's turn is answered as the existing accepted
  message: `{ ok: true, messageId: <first>, created: false }`. That is the
  shape clients already treat as an idempotent retry, so no new client error
  path is needed.
- A repeat of a spoken reply (echo) is refused with `live_voice_echo`, and
  nothing is stored.
- The first device to arrive wins. The later device's text is dropped.

`recent` is a small in-memory window, not a table. The facts it holds live for
seconds and stop mattering after a restart. The intake pipeline keeps the
recent turns. `NeoSpeech` exposes `recentReplies(sessionId, now)` over its
existing receipts; adding an `at` field to `Entry` is the only state change.

### 3. Interruption

- Closing live voice or stopping playback on one device cancels only that
  device's receipt. The others keep playing, as `dev` already does.
- Speaking on one device does not stop playback on another. There is no
  cross-device barge-in.
- A device that is mid-utterance plays the reply after the utterance is sent,
  as today (`SpokenReplies.waitsForMicrophone` on iOS, `hasUnsubmittedInput`
  on Android).
- Starting dictation on a device still stops speech on that device only
  (iOS `NeoStore.startRecording`).

### 4. Client changes (smallest first)

Web: none. Web has no live-voice entry (verify journey
`neo-live-voice-hidden.md`).

Android:

- `home/SpokenReplies.kt`: stop sending the hard-coded `voice: "vivian"` in
  `neo.speech.listen`. A device with no voice preference does not vote.
  Estimate: 1 line.
- `home/HomeSendState.kt` (`beginVoice(conversation = true)`): send `inputMode: "live_voice"` for conversation
  segments. Estimate: 3–5 lines.

iOS:

- No change for fan-out, ordering or voice: it already registers per client,
  sends its saved voice and `live_voice`.
- Check that a `live_voice_echo` refusal clears the live bubble quietly
  (`Store/VoiceConversation.swift` send result). Estimate: 0–8 lines.

### 5. The per-device voice setting

Each device keeps its saved voice and sends it with `listen`. iOS saves it per
daemon (`SpokenReplies.swift`, default `vivian`). It votes for the shared
reply voice through `replyVoice`. When devices disagree, the daemon's
configured voice decides, and every device hears the same voice, because there
is only one synthesis. The voice preview stays per device.

### 6. Tests and verification

Unit tests (Bun, the speech messaging area):

- `replyVoice`: agreement, disagreement with and without a configured voice,
  listeners without a voice.
- `liveVoiceRepeat`: a near-identical turn from another client inside 6 s,
  the same text from the same client (not a repeat), outside the window, and
  an echo of a reply spoken 5 s ago.
- `neo.speech.say` with two listeners holding different voices synthesizes
  once with the configured voice (extend
  `tests/unit/1-core/operations/neo-speech.test.ts`).
- `neo.message.send` with two near-identical live-voice sends from two
  clients stores one message and returns `created: false` to the second.

Verify with two simulators, following
`.claude/skills/verify/journeys/spoken-replies.md` (`serve multi`):

1. Pair an iPhone and an iPad simulator to one isolated daemon. Give them
   different saved voices.
2. Open live voice on both. Both must stay `microphone on`.
3. Feed both microphones the same fixture WAV at once. Expect one stored
   human message.
4. Ask for one spoken reply. Expect one synthesis request using the configured
   voice and `queued → playing → played` on both clients.
5. Close live voice on the iPhone mid-reply. Expect `cancelled` on the iPhone,
   `played` on the iPad, and the iPad microphone still on.

The journey file gains steps 1, 3 and the voice check in 4.

### 7. Out of scope

- Barge-in, where speaking interrupts a reply already playing.
- Acoustic echo cancellation across devices, or picking one "best" microphone.
- Merging two transcripts into one turn.
- A device takeover or handoff mode.
- Web live voice.
- Any new service, table or settings field.

## Change plan

1. Daemon reply voice: `replyVoice` and its call site.
   Estimate: 1 file, 15 lines, 40 test lines.
2. Daemon live-voice repeat and echo gate: the pure gate, the recent window in
   `neo.message.send`, `at` on speech entries.
   Estimate: 2 files, 60 lines, 90 test lines.
3. Android: drop the fixed voice and mark live-voice sends.
   Estimate: 2 files, 6 lines, 15 test lines.
4. iOS: quiet handling of `live_voice_echo`, if the check finds it needed.
   Estimate: 1 file, 8 lines, 20 test lines.
