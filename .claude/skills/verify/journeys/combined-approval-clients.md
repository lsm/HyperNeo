# Confirm a combined approval on web and Desktop

Build the web bundle into a fresh output directory. Use a short temporary
directory for the synthetic Desktop socket. Supply Playwright through
`NODE_PATH` and an installed Chromium through `VERIFY_BROWSER` if needed.

```sh
(cd packages/web && bun run build --outDir "$DIST")
VERIFY_PROOF_PREFIX=c- bash .claude/skills/verify/proof-run.sh \
  "$EVIDENCE" .claude/skills/verify/worker-action-input.ts --delete-web --dist="$DIST"
```

Check the wrapper exit code. The fixture first tries approval without
`confirmedCombined`. Expect `needs_second_confirmation`, an open card and zero
input attempts. The browser dismisses the native prompt and then accepts it.
Both prompts must match the daemon's `confirmText` exactly. Expect zero answers
on Cancel, one flagged answer on OK and two synthetic clicks total after replay.
A plain delete and a decline each send one unflagged answer with no prompt.
Expect one click for the plain delete and zero for the decline.

To check refusal handling, use a fresh run and intercept the browser's first
confirmed answer with Playwright's WebSocket route. Remove only
`confirmedCombined` on the way to the daemon. Expect a localized failure
notice, no raw refusal code or reconnect prompt, and an open card. Only a new
Approve and OK may send the next answer. Forward that answer unchanged.

For visual review, capture the synthetic card before the change and the native
prompt after it in both a headed browser and a freshly built Desktop app.
Use the same guarded preview and a fresh fixture per client. For Desktop use
an isolated home, a private webview and a runtime advert pointing to the
preview. Leave the synthetic socket in place and omit the driver and sidecar.
Press Approve in the conversation, cancel, then confirm from the inbox.
Check the answer count and audit entries as above. Keep window screenshots
with the private evidence. Page screenshots alone omit the system dialog.
