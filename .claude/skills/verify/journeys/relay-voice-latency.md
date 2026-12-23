# The latency report passes only a complete run inside the relay budgets

Debug builds on real phones record one JSON object per line. `platform`
(`iphone`, `android`), `network` (`wifi`, `cellular`) and `route`
(`tailscale`, `relay`) are on every line, plus one of:

- `{"metric":"health","ms":18.2}`: one `system.health` round trip.
- `{"metric":"stop_to_final","ms":240}`: `voice.stream.stop` to final transcript.
- `{"metric":"playback","loaded":true,"firstAudioMs":900,"longestGapMs":86,"gapsOver200ms":0}`:
  one 60-second spoken reply; `loaded` means a large transcript loaded during it.

```bash
bun scripts/relay-voice-latency.ts samples/*.jsonl; echo "exit $?"
```

Each platform and network needs, per route, 300 health calls, 50 speech
journeys, 20 loaded replies and 1 clean reply. The budgets are relay minus
Tailscale, from `docs/design/phone-relay-transport.md`. Exit 0 means a complete
run with no breach, 1 lists each `FAIL` line, 2 names a bad line.

Without phones, generate a synthetic run and check both outcomes:

```bash
RUN=$(mktemp -d)
for extra in 40 101; do
  EXTRA=$extra bun -e '
    for (const platform of ["iphone", "android"])
      for (const network of ["wifi", "cellular"])
        for (const route of ["tailscale", "relay"]) {
          const at = { platform, network, route };
          const ms = 100 + (route === "relay" ? Number(process.env.EXTRA) : 0);
          const line = (sample) => console.log(JSON.stringify({ ...at, ...sample }));
          for (let i = 0; i < 300; i++) line({ metric: "health", ms });
          for (let i = 0; i < 50; i++) line({ metric: "stop_to_final", ms });
          for (let i = 0; i < 21; i++)
            line({ metric: "playback", loaded: i > 0, firstAudioMs: ms, longestGapMs: 90, gapsOver200ms: 0 });
        }
  ' > "$RUN/$extra.jsonl"
  bun scripts/relay-voice-latency.ts "$RUN/$extra.jsonl" | tail -5; echo "exit ${PIPESTATUS[0]}"
done
rm -rf "$RUN"
```

The 40 ms run ends `2968 samples, 0 failures` and exits 0. The 101 ms run
breaches `health p50` and `send_to_audio p95` for all four phone and network
pairs, ends `2968 samples, 8 failures` and exits 1. Synthetic numbers prove the
judge only, never the relay.
