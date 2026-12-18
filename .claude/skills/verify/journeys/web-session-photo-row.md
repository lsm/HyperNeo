# Session photos and Read images share one paged row

Use the shared isolation in SKILL.md. `session-photo-row.sh` builds web, owns a
test daemon with fresh HOME, data and DB, and seeds one user message with two
photos and one Read result with two images. No provider, model or real data is
used. Supply NODE_PATH for Playwright and VERIFY_BROWSER for a Chromium executable.

```bash
NODE_PATH=<directory-containing-playwright> VERIFY_BROWSER=<chromium-executable> \
  bash .claude/skills/verify/session-photo-row.sh /tmp/hyperneo-photo-row-fresh 9477
```

- Opening the first photo of the user message shows `1 / 2`.
- Expanding the Read card shows both images; opening the second shows `2 / 2`
  and loads the full image from its `read-images` URL.

Evidence is `evidence/session-photo-row.json` and four screenshots. Delete the
run directory afterwards.
