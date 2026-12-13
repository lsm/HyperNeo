# Two microphones in one live-voice session

Use shared resource/isolation setup in SKILL.md and run:

```sh
bash .claude/skills/verify/proof-run.sh /absolute/new/evidence \
  .claude/skills/verify/live-voice-two-microphones.ts
```

This boots the production daemon on a free port with an empty temporary HOME
and database, no provider credentials and external HTTP refused. Two real
WebSocket clients open live voice on the same Neo session.

The proof requires:

- neither client receives a `stop` when the second one joins;
- two concurrent `live_voice` sends of the same words (different case and
  punctuation) store one human message, and the second send returns
  `created: false` with the first message's `messageId` and its own `requestId`;
- a different answer ("Yes.") from the second client is stored as its own
  message;
- one `neo.speech.say` reaches both clients as the same `say` event.

Inspect `live-voice-two-microphones.json` and the wrapper's exit status. It
does not prove microphone capture, speech recognition or phone playback; the
native spoken-replies journeys cover those.
