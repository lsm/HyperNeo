# Check provider drawer copy and Kimi region changes

Use Bun 1.5.0, an installed Chromium browser and existing Playwright
dependencies. Set `VERIFY_BROWSER` and `NODE_PATH` if needed. Build the current
web bundle in `packages/web`, then from the repo root run:

```bash
bash .claude/skills/verify/drawer-provider-review.sh "$SCRATCH" "$EVIDENCE"
```

The runner starts an isolated daemon in test mode. Only synthetic credentials
are entered. Its provider fixture refuses Kimi probes in both regions without
sending network requests. The browser also opens the same daemon on a plain
non-loopback origin resolved to loopback.

Check the Settings row, provider list, Kimi form, refusal, region change and
unsafe connection at 390 and 1280 pixels in English and Simplified Chinese.
Check that the key stays editable and the old refusal clears when the region
changes. The form explains where the key is stored. The unsafe screen has no
key field and opens the drawer's connection controls. Expect one credential
request per refusal and zero on the unsafe connection. Open Claude’s code
screen and cancel without opening the external sign-in page.
