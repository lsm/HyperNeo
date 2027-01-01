# Compiled CLI extraction stays within its memory budget

Use a macOS npm release archive containing `package/claude` and the SHA-256
of that executable from a trusted installation of the same release. This check
uses the archive directly and makes no provider requests.

```sh
mkdir -p "$RUN/home"
bun build --compile --outfile "$RUN/verify-extraction" .claude/skills/verify/compiled-sdk-cli-extraction.ts
env -i HOME="$RUN/home" NODE_ENV=test PATH=/usr/bin:/bin \
  "$RUN/verify-extraction" "$ARCHIVE" "$CLI_SHA256" "$RUN/evidence"
```

The extracted executable must match the expected digest. The helper records
extraction time and the standalone process's peak physical footprint in
`sdk-cli-extraction.json` and requires a peak below 100 MB. The daemon's
first-install peak and steady footprint require separate daemon measurements.
