# A photo over 3.75MB is shrunk, not refused

Follow [Verify](../SKILL.md) for isolation, browser dependencies and a fresh
web build. Choose a new absolute evidence directory and run from the repo root.

```sh
VERIFY_BROWSER="$CHROMIUM" NODE_PATH="$PLAYWRIGHT_MODULES" \
  bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/neo-oversize-photo.ts
```

The helper seeds a Neo conversation, pairs a synthetic browser, and writes a
noisy PNG over 3.75MB. It attaches the file in `/neo` and requires a
`Remove screenshot` chip, no "Image must be under" text and no Reconnect
button. Check `shrunk-attached.png`: the chip shows a JPEG well under the limit.

A photo that cannot be decoded shows a plain notice naming the file and saying
to attach a smaller image or crop it, without Reconnect or Settings links.
