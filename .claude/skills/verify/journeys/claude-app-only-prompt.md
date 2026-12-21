# Claude app prompts that Claude Code does not report

The Claude app raises some approvals itself, such as computer use and its
browser. Claude Code keeps `status: busy` in its registration, so only the app's
own log (`Library/Logs/Claude/main.log` in the home folder) says that the worker
is blocked.

Run case 17 of the shared helper with the setup in
[Claude turn-ended question cases](claude-turn-question-cases.md).

The case writes a synthetic app log beside a busy Desktop registration and checks:

- `work.status` turns from `running` to `needs_you`, and the text names the app
  and the reason from the pending tool call.
- The todo sweep and the session sync it starts with find the prompt. There is no timer
  for this check.
- Neo is told once, however often the daemon looks.
- The relayed card stays open while the prompt is open. It retires when the log
  records the answer, and the worker is `running` again.
- A second prompt is a new notice, also when it replaces one raised in the same
  second between two sweeps.

To check a prompt in the real app, read the log only. Never answer the prompt
for the human:

```sh
grep -E "tool permission request|permission response|Permission request" \
  ~/Library/Logs/Claude/main.log | tail
```
