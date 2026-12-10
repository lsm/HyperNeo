23. **An external worker can report milestones to its sending Neo.**
    Run `RUN=$(mktemp -d /tmp/hn-reply-XXXXXX)` then
    `bun .claude/skills/verify/external-reply-check.ts <free-port> "$RUN"`.
    It refuses 8399 and a busy port, starts a real isolated daemon in test mode
    with an empty environment and its own HOME/DB, and registers a synthetic
    idle Claude Code peer on a private Unix socket, with a `ps` stub that shows
    its permission mode. No provider, mock-model port or GUI is needed. RPC
    authenticates with the isolated daemon's local credential. The script seeds
    only this run's ask, approved todos and one choice card holding each, then
    answers the cards through real RPC so the todo runner sends its instructions
    through the native Claude inbox transport. It marks the first todo done
    through `neo.todo.done` before starting the second, because one worker
    takes one todo at a time.

    End state: `$RUN/observed.json` records the worker's actual incoming frames.
    The first instruction includes `hyperneo send <the actual root Neo id> --from claude-code:<peer id> --kind <kind>
    "<text>"`; an instruction already containing that line has one copy; a
    human-origin send has none. The script then runs the real CLI with a
    the synthetic Claude peer's sender identity and checks read-only that its blocker
    message reached that Neo's transcript. It stops its daemon and closes its
    peer socket even when an assertion fails. Save `observed.json` and the
    console output as before/after evidence, then remove the run directory.
    This proves real RPC/todo/inbox/CLI delivery with a synthetic peer, not
    Claude Desktop or Codex Desktop GUI rendering; those routes and direct
    `work.send`/`work.start` are covered by the daemon unit tests.

    The received brief must limit reporting to PR opened/merged/closed, blocked,
    a question, done or failed, with no acknowledgments or progress pings. The
    helper asserts that policy on the actual inbox frame and sends a structured blocked report
    through the CLI. This proves prompt delivery, not model compliance or queue
    filtering (the latter is tracked separately in #8647). It also checks that the worker conversation retains the blocked kind under the original receipt. No model turn is claimed by this transport-only journey.
