# Open a Claude permission question in the desktop app

Use Bun 1.5.0 and the installed Google Chrome with the isolated proof setup in
SKILL.md. Set `NODE_PATH` to the Playwright installation.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE/browser" \
  .claude/skills/verify/claude-question-open-web.ts
```

Click Open on the rendered permission card in six fresh browser contexts. The
synthetic RPC returns a checked Remote Control URL. For a session on this
computer the first handoff is the local Claude address. For a session on a
paired computer it is the checked Claude address. In each case, the fixture
accepts the launch, refuses the launch, or reports that Claude Desktop is
missing. Only the missing-app case hands the checked HTTPS link to the native
opener. Expect one tab per context, six recorded clicks and exit 0.

On Windows, the native opener reports a missing app when the OS returns
`ERROR_NO_ASSOCIATION`. On Linux, it reports a missing app when GIO finds no
registered Claude URI handler. With either condition, repeat a card click on
that platform and check that it opens the checked URL in the default browser.

With a macOS Tauri build from the same head, exercise the actual native bridge:

```sh
python3 .claude/skills/verify/desktop-session-link-http.py "$DESKTOP_EXECUTABLE" "$RUN/native"
```

The HTTP fixture attaches over IPv6 loopback using a temporary home and data
directory. The WebView reports that `invoke` is present and the session-links
command reaches native URL validation. The previous app reports a capability
denial. The invalid URL keeps the smoke independent of a Claude account.
Save both exit statuses, the browser screenshots, and the native invocation
result outside the disposable run.
