# Explicit batch and live voice URLs

Use the isolated launch and doctor workflow in the verify skill. Build the web UI
first. Run journey 2 with `voice.ts` to prove an explicitly configured live URL
still returns interim and final transcripts.

With that daemon still running, run:

```bash
VERIFY_PORT=19311 bun .claude/skills/verify/voice-explicit-endpoints.ts > "$RUN/evidence/batch.json"
```

The helper owns an ephemeral loopback HTTP ASR server and closes it in finally.
It uses only the isolated daemon supplied by VERIFY_PORT. It sets an empty live
URL with mode streaming, including an empty configured live part, records audio through the public stream RPC, and observes
batch transcription. Its ASR receives the configured version path and query
verbatim, then a full transcription URL including a trailing slash and query.
A direct voice.transcribe request also succeeds with the full stored URL.
The two recorded-stream batch fallbacks and the direct voice.transcribe request
all carry `X-Speech-Priority: interactive`.

Open `/settings?tab=voice`. With both speech to text switches on, choose Own
server in each, enter distinct addresses, press Save in each card, reload, and
confirm both values. Turn off Transcribe while speaking, reload, and confirm its
fields are gone while the other card keeps its address. Inspect desktop and
mobile widths; retain screenshots.

End state: batch.json records exactly three HTTP requests at the configured paths;
journey 2 records live transcripts; the settings page exposes two independent
persisted fields. Save evidence outside the synthetic daemon directory, stop the
owned daemon and mock, and remove their temporary data.
