# New Neo question cards have tappable choices

Run the proof with Bun 1.5.0, a fresh scratch directory, and a fresh evidence
directory for each invocation. To capture the web screens, build web on the
revision under proof and set `NODE_PATH` and `VERIFY_BROWSER` to installed
Playwright and Chromium as described in the verify skill.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/neo-question-options.ts after
```

The Neo MCP operation refuses a reply-only ask before it writes a card. A
focused discussion opens a choice with both buttons and the existing Open link
at desktop and mobile widths. Reply in chat opens a quoted composer on the
choice, and clicking a choice records it. The human operation door reads and
answers a stored reply card seeded in the isolated database.

Use `probe` to check the operation receipts without a browser. On the parent
revision, use `before` with the same helper to capture the focused reply-only
card. Save the wrapper's exit status, the receipts, and both widths' screenshots.
