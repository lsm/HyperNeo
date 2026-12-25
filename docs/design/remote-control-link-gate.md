# Remote Control link gate

HyperNeo opens a Claude Desktop session on claude.ai only after a check says Remote Control is on for that session. This applies to `claude-desktop` sources only.

Claude Desktop's session record keeps old bridge ids after Remote Control disconnects, so a link built from the record alone can be dead. The record alone never counts as "on".

Open on a question or publication calls `neo.session.follow`, which runs the `claude-remote-control-ensure` pipeline. It tries the session's running process first, then the full check through Claude Desktop's native tools. It returns a URL only when one of them says on.

## The running process answers first

The full check needs a helper turn and takes several seconds. A running Claude process keeps its current bridge id in its registration file and clears it when Remote Control is turned off. The ensure returns that link when all of these hold:

- the session is open and is not a HyperNeo helper;
- exactly one live process runs the session;
- the registration names that process and session, and its start time equals, to the second, the start time the OS reports for the process id;
- the registration has a valid bridge id.

Otherwise Remote Control is off, and Open turns it on:

- a worker turn HyperNeo started: a `remote_control` request on that turn's own input, while the turn or its background commands keep running;
- a session nothing runs: a background start with `--remote-control`;
- a session Claude Desktop runs: the full check through the helper;
- a session in a terminal or another program: HyperNeo cannot reach it and says so.

Open answers within 45 seconds. If Remote Control is still turning on then, it says so and the next Open joins the same request. A viewer on the session's own computer never comes here: `neo.session.link` marks the session `sameMachine` and the app opens it directly. A public IPv4 address never counts as the same computer, because a whole network can share it.

Known limit, accepted for speed: if the bridge breaks without Remote Control being turned off, for example because another device took it over, the registration still says on and Open can lead to a dead link. The full check would instead ask Claude Desktop to turn Remote Control on again.

Also accepted: start times are compared to the second, so a process id reused within the same second as the recorded start would still match. This is very unlikely.
