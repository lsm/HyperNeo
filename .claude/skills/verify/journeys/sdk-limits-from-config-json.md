# config.json sets the SDK startup and stream limits

```sh
bash .claude/skills/verify/sdk-limits-config-file.sh /absolute/fresh/evidence-dir
bash .claude/skills/verify/sdk-limits-config-file.sh /absolute/fresh/baseline-dir --no-file
```

Ports 8000 and 8001 must be free. The script writes
`{ "sdkAcp": { "sdkStreamSilenceTimeoutMs": 2000 } }` into the run's data
directory and runs `deferred-startup-retry.ts` in `stall` mode without
`HYPERNEO_SDK_STREAM_SILENCE_TIMEOUT_MS`. The helper waits 20 s for the real
watchdog's "The model sent nothing" notice, so it passes only when the file's
2 s value reaches the watchdog. With `--no-file` the 180 s default applies and
the run must fail on `stream-stall retry notice was not published`. Before the
`sdkAcp` call sites read the resolved config, the file run failed the same way
and the daemon log said `unsupported section sdkAcp`.

Evidence: `proof.log`, `deferred-retry.json` and `run-status.json` in the
evidence directory. The mock model stands in for a real provider.
