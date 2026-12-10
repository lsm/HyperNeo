# A request to Neo from a non-worker stays open until Neo closes it

Use shared isolation and cleanup in `../SKILL.md`. This proof boots one fresh
synthetic daemon on an ephemeral loopback port with the job processor stopped,
so no model, provider, browser or external HTTP is used. A synthetic Claude
Desktop peer listens on a private Unix socket and acknowledges inputs in its
synthetic transcript. The helper refuses real app launches and process discovery.

```bash
TMPDIR=/private/tmp bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-request-todo.ts
```

The helper sends `message.send` with kind `question` to a synthetic Neo
through the daemon's real operation registry, as an in-process session that
works no open todo. Observe `neo-request-todo.json` and the mailbox queue:

- the daemon records one open ask with one approved todo whose title is the
  request's first line and `named.requestFrom` the sender, and the ask's origin
  message is the delivered message;
- the real `neo.snapshot` keeps `named.requestFrom` on that request todo and
  sends `named: null` for the ordinary worked todo, so clients can hide
  internal requests;
- the human's `neo.snapshot` (local RPC caller) lists the worked todo in
  `humanQueue` and never the request todo;
- Neo does nothing; the real pack sweep (`NeoService.sweepPacks`) includes the
  request in one waiting list at 30 minutes and one more at one hour;
- Neo closes it with the real `neo.todo.done`, which queues one
  `neo.request.reply` job; running that job (the job processor is stopped, so
  the helper runs it) delivers through `message.send`. The sender's mailbox
  gets exactly one message from Neo naming the request and Neo's reason, Neo's
  conversation reader holds exactly one outbound answer, the human's view of
  that reader holds none, and retiring the
  closed todo queues no second one;
- the same request 11 minutes later is rejected with `request_closed` and
  queues no mailbox wake;
- closing a request whose sender session does not exist succeeds; its reply
  job is rejected and wakes Neo with "did not reach session";
- a question from the worker of an open todo records no request todo, and its
  delivered `<session-message>` carries no `ask` attribute;
- a new request is delivered with its ask id; neo.todo.add refuses work on
  that request ask and leaves its reply todo intact.

The helper also sends a request through the session CLI with a synthetic
`CLAUDE_CODE_SESSION_ID` and closes it through `neo.todo.done`. Check that
`desktopAddress` records the canonical Desktop address in both the delivered
envelope and the todo's `requestFrom`. Run the real
reply job and one worker-input processor tick. The synthetic Desktop peer must
receive exactly one answer on the live inbox and Neo must get zero failure
notices. Check `desktop.result`, `desktop.inputs` and the wrapper exit code.
This observes the native transport with a synthetic peer. The Claude Desktop
GUI and a live attached daemon are outside this proof.

The helper fills the request-reply transport's rate limit with six replies to one
requester during the same minute. Check `rateLimit` for a reply deferred for
exactly ten minutes on its tenth deferral, then delivered once after the delay.
Another reply already at the cap sends one notice to Neo with the rate-limit
reason and queues no further attempt.

Pass includes `work_on_request_ask=refused`. Run the
[paired inbox journey](paired-claude-inbox-reply.md#closing-a-request-from-a-paired-worker)
to check delivery to a remote requester. These checks use synthetic inboxes.
