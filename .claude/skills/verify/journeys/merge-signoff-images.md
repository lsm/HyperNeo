# Screenshots on merge sign-off cards

Build web and launch an isolated run as in the merge sign-off card journey.
Run the browser helper from the checkout with Playwright and Chromium available.

```bash
node .claude/skills/verify/merge-signoff-card-web.mjs "$VERIFY_PORT" "$RUN"
```

The seed replaces only the run's GitHub stub with synthetic Git responses for
two screenshots at a separate asset commit. The second blob initially fails.
The next refresh adds it to the same card and a third refresh does no work. The document must contain only
the change and verification. Inspect the English card at both widths for
Before and After attachments. Open Preview must show a gray Save button on
desktop and a blue one on the phone layout in the two preview screenshots.
