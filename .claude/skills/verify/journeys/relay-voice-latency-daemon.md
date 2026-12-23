# The latency test daemon answers a phone with a fixed 60-second reply

`scripts/relay-voice-latency-daemon.ts` starts an isolated daemon with a fake
speech recognizer, a fake voice and a 2 MiB session. Each message sent to Neo is
answered with 60 seconds of synthetic speech; no model is called.

```bash
RUN=$(mktemp -d) PORT=9377
isolated=(env -i HOME="$RUN/home" HYPERNEO_DATA_DIR="$RUN/data" NODE_ENV=test PATH="$PATH")
"${isolated[@]}" bun scripts/relay-voice-latency-daemon.ts "$RUN" $PORT > "$RUN/daemon.log" 2>&1 &
DAEMON=$!
until grep -q '^ready' "$RUN/daemon.log"; do kill -0 $DAEMON || break; sleep 1; done
"${isolated[@]}" bun .claude/skills/verify/voice-latency-phone.ts $PORT \
  "$(sed -n 's/^transcript session: //p' "$RUN/daemon.log")"; echo "exit $?"
kill $DAEMON; wait $DAEMON; rm -rf "$RUN"
```

The session holds 20 messages, one `message.sessionTranscript` page, which is
what the apps load. The stand-in phone must exit 0 and print `health` `ok`, the
recognized text, `replyBytes` 2880000 and a `transcriptBytes` above 2097152.

For a real phone, keep the daemon running, publish it with
`tailscale serve --bg http://127.0.0.1:9377`, and pair with
`"${isolated[@]}" bun packages/cli/main.ts pair --qr --address https://<this-machine>.<tailnet>.ts.net`.
