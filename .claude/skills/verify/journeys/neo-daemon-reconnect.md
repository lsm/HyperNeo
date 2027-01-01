# Neo across a daemon restart

Build the web bundle from the checkout under test using Bun 1.5.0. Set
`TMPDIR` to the job scratch directory and supply Playwright and Chromium using
the browser setup in the verify skill. Set the evidence path to an existing
directory outside the disposable run.

```sh
node .claude/skills/verify/neo-daemon-reconnect.mjs "$EVIDENCE" restart
```

The helper enables Neo's desktop layout in a browser, pairs with an isolated
daemon, opens Neo, and stops the daemon. While it is down, choose
Settings → Troubleshoot → Refresh Neo. The
conversation shows the quiet reconnecting status without a transport alert.
Restart the daemon on the same port. Without reloading or clicking Reconnect,
the original tab can read a Neo snapshot and shows the conversation with no
transport alert.

Keep the outage and recovered screenshots, the counts in the JSON result, and
the doctor output for both daemon starts.
