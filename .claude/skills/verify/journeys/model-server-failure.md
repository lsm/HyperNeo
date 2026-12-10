# A crashed model server is shown as a server failure, not as overloaded

Build web and run the resource check first, as in ../SKILL.md. Choose two free
ports and an absolute evidence directory. Put Playwright on `NODE_PATH` and
select a headless Chromium with `VERIFY_BROWSER` if needed.

```sh
VERIFY_MOCK_PORT=9472 bash .claude/skills/verify/with-run.sh bash -c '
  .claude/skills/verify/launch.sh 9471 "$RUN" &&
  node .claude/skills/verify/model-server-failure.mjs 9471 /absolute/evidence http'
```

The helper owns a loopback OpenAI-style model server and adds it as a custom
endpoint. Every turn fails with `server_error`: "engine stopped unexpectedly,
exit code 1", plus an address and a key that must not reach the chat. `http`
answers with status 500. `stream` answers 200 and fails inside the stream, so
the SDK falls back to its non-streaming request.

The real Claude CLI retries, then reports the failure. Require:

- the chat says "The model server failed: engine stopped unexpectedly, exit code 1"
  without "overloaded", the address or the key;
- the turn is held with reason `server_error`, and the session page says the
  model server failed and is retrying;
- once the server answers again, the held turn resumes by itself, the reply
  appears and the line goes away.

`overload` is the control: the same status 500 with "the engine is overloaded"
must still be held and shown as overloaded.

Run all three modes. Each takes about six minutes, because the five-minute hold
runs at its real pace. `observed-<mode>.json` and the screenshots hold the
evidence.

The helper caps the CLI at three retries through the run home's settings. With
the CLI's default of ten, the daemon's recovery for a message without any model
output can end the turn before the last retry. `VERIFY_CLI_RETRIES` changes the
cap and `VERIFY_HOLD_MINUTES` the wait for the hold.

If the headless browser aborts on the host, keep its log and set
`VERIFY_DAEMON_ONLY=1`. That still checks the retries, the chat message, the hold
reason and the recovery, but not the page; report the page as unverified.

`provider-overload-hold.md` covers a real 529, which stays overloaded.
