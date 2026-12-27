## Claude Desktop delivery: direct, fresh receiver mode, stopped auto turn

Read shared `SKILL.md` first. From the worktree root:

```bash
RUN=$(mktemp -d /private/tmp/hn-claude-delivery-XXXXXX)
mkdir -p "$RUN/home" "$RUN/bin"
env -i HOME="$RUN/home" PATH="$RUN/bin:$PATH" NODE_ENV=test \
  HYPERNEO_DATA_DIR="$RUN/data" LOG_LEVEL=warn \
  bun .claude/skills/verify/claude-delivery.ts 9383 "$RUN"
```

The helper owns an isolated daemon and RPC socket, a synthetic private Claude
inbox socket, and the synthetic `claude-b1-cli.ts` fixture. It reads no real DB,
credentials, Desktop records or settings and drives no GUI. Allow about three
minutes: held direct messages exercise the production confirmation deadlines.
It closes its sockets and daemon in `finally`. The older `claude-b1.ts` command
is an alias to this current journey.

Check `evidence/observed.json` and `native-events.jsonl`:

- `work.start` prepares and imports one worker in auto. A live target receives
  directly, including its initial task: the work.start receipt must match the
  initial inbox frame UUID and no initial relay may be spawned. It never opens
  a Desktop helper.
- Direct sends to both auto and bypass receivers must be confirmed without a
  relay or held receipt. The synthetic socket applies Desktop's bypass-side
  rule to the actual frame, rather than accepting every payload. Sender mode
  comes from a fresh receiver-metadata read before sending: prompting for
  non-bypass receivers, bypass for bypass receivers.
- After an unconfirmed direct input, the synthetic receiver's Desktop mode
  changes while the daemon is waiting. For auto, default and acceptEdits, the
  retry relay runs in auto; for bypassPermissions it runs in bypassPermissions.
  Each returned receipt identifies the completed target exchange. This must
  use the receiver transcript's latest interactive turn when it records a mode.
  Otherwise it uses the verified live receiver PID's launch mode, then a fresh
  metadata read.
  The [stale-mode hold journey](claude-desktop-held-retry.md) covers a record
  that stays auto while its live process remains bypass.
- If the relay also refuses, the returned `not_delivered` names the receiver's
  current mode and the relay reason. A mere socket write is not proven delivery.
- Two sends to the stopped imported target run `claude -p --resume` in auto,
  return confirmed receipts and create no helpers or additional Desktop imports.
  They never request a Desktop warm spawn, which can be refused at its cap.
- Delivery leaves Remote Control alone. One `work.remoteControl` call resumes
  the same stopped worker in the background in auto mode with Remote Control
  enabled. It returns `on`, `delivered: false` and the synthetic link without
  a helper request or a Desktop record change. This does not prove a live
  phone connection.
- The synthetic global settings sentinel remains unchanged.

The focused `claude-remote-control.test.ts` and `claude-desktop-adapter.test.ts`
contracts cover ownership refusal, receiver-mode retries, error details,
headless input receipts, and retention of the existing authorized helper.
Historical native-message receipt decoding remains covered for earlier sends.

Real Desktop permission-mode and governor behavior requires an explicitly
human-authorized real-route check. Synthetic evidence does not establish live
rendering, phone delivery or that the installed Desktop will start a process.
Never restart the live daemon, automate the GUI or change global settings as
part of this journey. Deployment and the final live check belong to Neo and
the coordinator for this fix.
