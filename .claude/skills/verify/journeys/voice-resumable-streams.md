# Resume a voice recording after a dropped connection

Run from the worktree root using the shared isolated proof setup:

```bash
bash .claude/skills/verify/proof-run.sh /absolute/new/evidence .claude/skills/verify/voice-resumable-streams.ts verify
```

The helper starts only its own source daemon, a fresh HOME/database, GitHub stub
and an ephemeral Deepgram-protocol ASR fake. No phone, provider credentials or
live daemon is involved. Through public RPC and HTTP it creates and redeems a
synthetic pairing code; the resulting secret stays in memory. A reconnect uses
that same device credential. The helper terminates its synthetic phone socket
with code 1006, resumes the stream, replays full and partial overlaps, then stops.

Require exactly the original unique PCM samples at ASR, one complete transcript
and one final event routed to the rebound connection. First the helper checks
legacy append/stop through the isolated local credential. It then checks nine
paired legacy reconnect/start cycles without offset or resume: the ninth succeeds and superseded ASR sockets
retire. Unit contracts protect live/other-device capacity, a start/resume race
and audio retained when a replacement fails.

Run the same command with `opus-quick` in place of `verify` for the buffered Opus
replay. The fake recognizer enforces a 32 KiB WebSocket message limit. Require
the whole replay to appear as an interim on the rebound client before Stop,
with ordered decoded audio and no oversized recognizer message. This mode
does not check the real-time grace expiry.

An unauthenticated socket must receive HTTP 401. After a second paired device
disconnects from its recording, the first device must fail to take it over and
the second must be able to cancel it. Synthetic pairing secrets must be absent
from retained evidence. The test stub refuses all Keychain access and records
the SDK's blocked probe separately from unexpected credential discovery.

Finally disconnect another paired stream. Its ASR socket must still be open at
119 seconds, close by the check at 121 seconds without another RPC, and resume
must return VOICE_STREAM_NOT_FOUND. This exercises the real grace timer; unit
contracts separately pin its exact boundaries.

Evidence: voice-resumable.json, daemon.log and run-status.json. Only synthetic
sample numbers and outcome metadata are retained; the shared wrapper removes
temporary data. `quick` instead of `verify` skips the real-time expiry check and
must not be reported as full grace verification. This proves the daemon's
protocol and real pairing path, not physical-phone audio or a production network.

The RPC proof also cancels a detached paired recording without resuming first:
the ASR connection closes and another resume returns `VOICE_STREAM_NOT_FOUND`.
