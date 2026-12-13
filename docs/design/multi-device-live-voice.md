# Multi-device live voice

## Goal

With live voice open on two or more of the human's devices at once, every
microphone can speak, every device plays every spoken reply, and no device is
stopped when another joins.

One measurable result: two simulators in one live-voice session each send an
utterance, and the daemon records `played` for the same reply on both clients
from one synthesis, with neither microphone stopped.

Bare daemon file names (`speech.ts`, `speech-audio.ts`, `intake.ts`) are in
`packages/daemon/src/lib/neo/`. Other daemon paths are relative to
`packages/daemon/src/` unless given in full. iOS and Android paths are relative to each app's source root in its own
repository, read at its main branch on 2026-12-13.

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
  (`lib/rpc-handlers/voice-handlers.ts:111`, `:222-292`). Two devices can already
  stream at once.
- The takeover stop reason no longer exists: `stop` carries only `sessionId`
  (`lib/operations/client-event-schemas.ts:15-18`). The shelved iOS takeover change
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
- Order is the order the daemon's single writer commits them. Each send
  goes through the `sdkNeoIntake` write (`intake.ts:370-414`,
  `storage/repositories/neo-conversation-ask-repository.ts:338-357`). Neo's
  session queue already serializes turns after that.
- The text used is the device's own transcript. Nothing is merged across
  devices.

Two pure checks run only for `inputMode: 'live_voice'`. Both err toward
keeping a turn: a missed duplicate costs Neo one repeated line, while a wrong
drop loses the human's words.

Same utterance from two microphones. This check runs inside the
`sdkNeoIntake` write, so concurrent sends are decided in commit order and
cannot both pass:

```text
sameUtterance(text, previous) -> boolean
  previous = this conversation's last live-voice human message,
             read in the same write
  true when previous was created at most 2 s earlier and
    the normalized texts are equal, or
    both have at least 12 characters and character-bigram similarity >= 0.9
```

Containment is not a match, so a short "yes" after a longer sentence is kept.
The 2 s window cannot catch one device repeating itself: a device ends an
utterance only after at least 2.4 s of quiet (iOS `ConversationPause.delay`,
Android `SpeechClock.due`), and 4 s after a short one. Two microphones hearing
the same words end them together and send within transcription latency.
So no device identity is needed.

A match stores nothing. The send returns
`{ ok: true, requestId: <this request>, messageId: <previous>, created: false }`.
That fits the result schema (`intake.ts:100-109`). The success path today
returns the request's own id as `messageId` (`intake.ts:388-392`); this branch
returns the previous message instead. Clients must accept a `messageId` that
differs from their own request id. The client slices check this.

No record is kept for the dropped request. If its response is lost and the
client retries after the window, the retry is stored as a second message.
Neo then sees one repeated line, the same cost as a missed duplicate. A
durable request map would cost a new record for a benign case, so this design
accepts that cost.

Echo of a reply. This check runs in the `neo.message.send` pipeline before
`persistNeoIntake` (`intake.ts:681-698`). Its input is read from `NeoSpeech`:

```text
echoesReply(text, audibleReplies) -> boolean
  audibleReplies = reply texts of this session with a receipt in `playing`
                   on any client, or that went from `playing` to `played`
                   or `cancelled` at most 3 s ago
  true when the normalized text is at least 12 characters and
       character-bigram similarity to an audible reply is >= 0.8,
       or the text is contained in one
```

Queued and never-played replies are not audible and never count. A receipt
that ends `failed` does not count either, even after `playing`. An
echo is refused with `live_voice_echo` and nothing is stored. `NeoSpeech`
gains `audibleReplies(sessionId, now)` over its existing receipts. The only
state change is a `stoppedAt` time on `Entry`, set when a `playing` receipt
becomes `played` or `cancelled`.

Slow devices are an explicit exception to the goal. A device with four
replies still unplayed is skipped for the next reply and gets a `failed`
receipt (`speech.ts:536-570`). When every device is that full, the reply is
refused with `speech_queue_full` and no receipt (`speech.ts:539`). This design
keeps both. A device four replies behind is not in a live conversation, and an
unbounded queue would play stale replies for minutes. The human's sign-off on
this design covers that exception.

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
- `home/HomeSendState.kt` (`beginVoice(conversation = true)`): send
  `inputMode: "live_voice"` for conversation segments, and accept a
  `created: false` result whose `messageId` is another request's. Estimate:
  3–8 lines.

iOS:

- No change for fan-out, ordering or voice: it already registers per client,
  sends its saved voice and `live_voice`.
- Check that a `live_voice_echo` refusal clears the live bubble quietly, and
  that a `created: false` result with another request's `messageId` counts as
  sent (`Store/VoiceConversation.swift` send result). Estimate: 0–10 lines.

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
- `sameUtterance`: equal text inside 2 s, a near match of two long texts, a
  short text contained in the previous one (kept), the same "yes" 4 s apart
  (kept), and a match after 2 s (kept).
- `echoesReply`: text matching a reply that is `playing`, one that stopped
  2 s ago, one that stopped 5 s ago (kept), one that was only `queued`
  (kept), and one that failed after `playing` (kept).
- `neo.speech.say` with two listeners holding different voices synthesizes
  once with the configured voice (extend
  `tests/unit/1-core/operations/neo-speech.test.ts`).
- `neo.message.send` with two equal live-voice sends started concurrently
  stores one message and returns `created: false` with the first
  `messageId` to the other. Two different texts store two messages.

Verify with two simulators, following
`.claude/skills/verify/journeys/spoken-replies.md` (`serve multi`):

1. Pair an iPhone and an iPad simulator to one isolated daemon. Give them
   different saved voices.
2. Open live voice on both. Both must stay `microphone on`.
3. Feed both microphones at once while the speech-recognition fixture returns
   the same transcript to both streams. Expect one stored human message. Then
   return different transcripts. Expect two stored messages.
4. Ask for one spoken reply. Expect one synthesis request using the configured
   voice and `queued → playing → played` on both clients.
5. Close live voice on the iPhone mid-reply. Expect `cancelled` on the iPhone,
   `played` on the iPad, and the iPad microphone still on.

Today's fixture returns one fixed transcript to every voiced stream
(`.claude/skills/verify/spoken-replies.ts:106-117`). The journey gains a
per-stream scripted transcript, steps 1 and 3, and the voice check in step 4.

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
2. Daemon same-utterance check inside the `sdkNeoIntake` write.
   Estimate: 2 files, 35 lines, 60 test lines.
3. Daemon echo check: `echoesReply`, `audibleReplies` and `stoppedAt`.
   Estimate: 2 files, 40 lines, 60 test lines.
4. Android: drop the fixed voice and mark live-voice sends.
   Estimate: 2 files, 10 lines, 20 test lines.
5. iOS: quiet handling of `live_voice_echo` and a shared `messageId`, if
   the check finds it needed.
   Estimate: 1 file, 10 lines, 20 test lines.
