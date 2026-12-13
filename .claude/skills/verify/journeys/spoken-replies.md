# Neo speaks independently of screen publications

Use shared resource/isolation setup in SKILL.md and run:

```sh
bash .claude/skills/verify/proof-run.sh /absolute/new/evidence \
  .claude/skills/verify/spoken-replies.ts verify
```

This boots the production daemon with an empty temporary HOME/database, no
provider credentials and external HTTP refused. Two real WebSocket clients call
the operation door; Neo speaks through the real MCP adapter. Require delivery to
every opted-in client in the session, stable-request retry deduplication, foreign-client ack
refusal, separately saved playing/played states, cancellation on disconnect,
no replay on explicit opt-out and zero extra publications.

On a paired socket, close after end before playback confirmation. Rebind the
same device and session. Require one matching say, 40 PCM chunks and end,
then silence on reconnect after played. Only the latest interrupted reply is
eligible, once within two minutes of dispatch. Reuse the speech ID. Clients
must forget discarded incomplete streams, keep ready or playing copies and
suppress duplicates. Acknowledge a retained clip on the new socket.

spokenDelivered means a listener socket accepted say. Only played confirms
playback. Send optional lastAppliedPublicationSeq on neo.speech.listen and
neo.speech.ack. Send ack state audio_end on valid end before playback.
Require the device diagnostics for sequences 42 and 43 and audio_end with
the matching speech ID. The receipt must still be queued until playback. All writes use the real writer
worker. Inspect spoken-replies.json and the wrapper's exit status.

Add `workers` after `verify` to exercise the composer's non-Neo session. The same
authenticated WebSocket operation door enables listening for two synthetic
worker sessions in turn. A synthetic successful SDK result goes through the
production session event subscriber and existing speech/audio path: only the
listened session emits say/40 PCM chunks/end, and its acknowledgment is saved.
Require the first three sentences, a 240-character cap (focused suite), no code
block or tool-progress speech, no duplicate result replay, stop on composer
switch and no late speech from the old session. Retain session-speech.json.
This proves real daemon/client delivery with a synthetic result, not provider
wording, microphone routing, phone playback or a real model turn.

iOS composer contract: `configureSpeech(sessionId: composerId, enabled: true,
voice: voiceId)` calls `neo.speech.listen` with that sessionId, enabled, audio:true
and voice; `listenSpeech(..., enabled:false)` stops it. Route the transcript with
the same session target/send operation as typed input. Acknowledge `neo.speech`
events with their own sessionId and id through `neo.speech.ack`; the events keep
the existing say/audio/end/stop protocol. Neo retains explicit say/publication
speech; workers receive a short daemon-spoken final result and no say tool.
A client switching sessions or registering again receives an ordinary stop.
Other listeners keep their subscriptions and pending replies. Shared replies use the lowest explicit voice ID in ASCII order among
receiving audio clients, falling back to the backend default if none choose.
Preview stays local to the requesting device. In synthetic verify mode, join
Vivian and Ryan in both orders. Require one Ryan request per reply in
shared-voices.json and 40 audio chunks on each device per reply.

Successful speech receipts must also carry the one-sentence reminder to add no
assistant text this turn except a requested transcript/record or the required
scheduled-wake summary; it must not repeat the spoken content. Rejected and
cancelled speech has no reminder.

Fill one queue and require a failed receipt for that listener while the other
receives the reply once. A retry must not replay it. Disconnect with pending
speech and require cancellation. The
focused speech suite additionally checks independent session opt-out and delays
the real audit write to reproduce an acknowledgment racing a client disconnect.

`serve` mode is the companion native Simulator fixture: ports18554/18555, public
synthetic PCM, no model or microphone. The iOS spoken-replies journey owns it and
drives actual drawer controls and playback; protocol proof alone does not prove
the phone speaker, rendered UI, a real model's wording or native audio routes.

For the two-device journey, use `serve multi` with two available iOS simulator
slots. Set `VERIFY_SPEECH_PORT` to a free loopback port and reserve the next
two ports for the fixtures. Pair both apps to that isolated daemon. Use silent
fixture microphones. Open voice on the phone, then the tablet. Request
`/speak-long` on the fixture port and keep its reply ID. In `/evidence`,
require two different clients with that ID and state `played`, and a
`syntheses` increase of one. Repeat and close voice on the phone after both
receipts reach `playing`. Require one `cancelled` and one `played` for the new
ID. Check that the tablet still shows its microphone on. Shut down both
simulators and stop the fixture.

Speech and playback events reuse the existing accepted-operation SQLite audit.
Deduplication covers the last1024 utterances of the current daemon process,
including client reconnects; it is not a crash-recovery/outbox protocol. Startup
never replays stored audit history, and no audio or new schema is stored.

For server-pushed PCM, reserve18555 for the helper's synthetic TTS server.
`verify` also opts into audio on the second client and requires40 ordered PCM
chunks, the first before `end`, then a persisted played receipt. The production
daemon configures HYPERNEO_SPEECH_URL; the phone sends only a voice id. Catalog
and preview go through the operation door. Synthesis runs outside the admission
serial queue, with one upstream request at a time; synthesis stops when its last audio recipient leaves. No audio or credentials are persisted. Phone playback and
buffering are separately proved by the native spoken-replies journey.

The replay also sends real neo.message.send input through the authenticated RPC
door and reads its stored SDK prompt: require [input: live_voice] while retaining
the original human content. The focused intake suite checks the input-mode
matrix. Voice is an input method; it does not inject a speak-first command.
Preserve the existing Neo system prompt and its explicit speech behaviour.

Production synthesis uses the operator-provided HYPERNEO_SPEECH_URL base, with
/v1/audio/speech and /v1/audio/voices beneath it; the phone does not configure
a second TTS endpoint. The audio opt-in receives pcm16 mono24kHz, ordered base64
chunks no larger than3840 bytes, then end; playing/played remain phone receipts.
The verify wrapper supplies a loopback synthetic upstream and must never inherit
that production setting or any credentials. Successful local synthetic streaming
does not establish the health or speed of the production GPU service.

For failure isolation, run the focused neo-speech suite through Vitest. Inject an
upstream read failure followed by a rejected failure-receipt write: the next
healthy request must still synthesize and deliver audio/end, with no unhandled
rejection. Catalog calls with missing, unavailable or invalid backend configuration
must complete with ok:false and a fixed reason; valid voices still return and an
unexpected infrastructure exception remains a failed operation.
The real WebSocket proof also flips only its synthetic catalog upstream to503,
requires a completed ok:false speech_backend_unavailable result, restores the
upstream and requires a successful catalog before streaming the next utterance.
For transport failures it closes the synthetic upstream listener, requires the
same typed unavailable result through the real WebSocket door, restarts only
that listener and requires catalog recovery. Focused tests also require typed
unavailable results for fetch connection errors and timeout/abort rejections;
unexpected infrastructure errors still fail the operation.

`upstream <explicit-base-url>` mode checks an independently managed synthesis
service. Only run it with an explicitly authorized backend; it never changes
or stops that backend. Both the 503 toggle and listener-close failure injection
are limited to local synthetic mode. Upstream mode checks a healthy catalog and
streaming, and reports both injected-failure evidence flags as false. Invalid
backend configuration includes malformed URLs and missing schemes; both must
return invalid_speech_backend without attempting a network request.

Include neo-refusals.test.ts and operation-name-families.test.ts with the focused
speech/intake suite: catalog rejection codes need an actionable shared explanation,
and the registered speech operation names must remain sorted. The complete static
check alone does not execute those runtime registration guards.

For server latency diagnostics, require voice-timing.json from the same real
WebSocket/MCP replay. One speech id must connect queued, request_started,
first_chunk, first_chunk_sent and finished; a live input has its message id at
durable acceptance. The focused speech/intake/publication tests also hold the
writer or audio source to prove timestamps occur at their actual boundaries,
exclude text/PCM and preserve retry deduplication. Publication persistence and
playing receipts are server observations, never screen-visible or first-played
timestamps. Query exported timing events or explicitly selected daemon JSONL
files with voice-timing-read.py; it only prints fixed stages, ids and times.
No phone timing or exact input-to-say attribution is inferred from proximity.

The real MCP say result must carry speech-only guidance after successful queued,
playing or played admission: do not duplicate the utterance as screen/final text,
but still publish substantive results separately. Submitted is not confirmed
playback. Rejections, cancelled/failed retries and non-say operations must not
carry that guidance. Keep this as model guidance, without blocking publications
or adding timers; do not claim a synthetic tool result proves model compliance.
