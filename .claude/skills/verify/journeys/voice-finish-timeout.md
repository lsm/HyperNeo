# Recover a recording when the ASR worker never acknowledges finish

Run from the worktree root with Bun 1.4.4 and a fresh evidence directory:

```bash
bash .claude/skills/verify/proof-run.sh /absolute/new/evidence .claude/skills/verify/voice-resumable-streams.ts finish-timeout
```

An isolated source daemon uses a real threaded relay and loopback ASR fixtures.
The daemon preload drops only the finish command for the marked PCM recording,
leaving its relay and socket alive. The worker's own finish timer never starts.

The paired client's Stop RPC must return the batch transcript within the proof's
10-second deadline. Require exactly one final event and one upload containing
the original PCM samples, plus closure of the live ASR socket. The helper also
exercises ordinary streaming, reconnection and cancellation. It skips the
two-minute detach expiry check.

Check `voice-resumable.json` and `run-status.json` for the RPC result, event and
upload counts, elapsed time and clean daemon exit. This exercises the phone's
RPC path with synthetic PCM.
