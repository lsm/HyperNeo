# Remote work send certainty

Run the [paired inbox journey](paired-claude-inbox-reply.md) on the candidate
tree. Check that the first refusal produces zero inbox frames and that the
paired retry produces exactly one frame, a delivery receipt, and a reply in
the sender's mailbox. Check the proof exit code and the daemon exit codes.

The `remote work.send preserves certainty` cases in `work-verbs.test.ts`
exercise the failure boundary. The closed listener receives zero requests and
returns `notSent`. The delayed WebSocket upgrade succeeds with the registry's
normal deadline, and the peer closes after receiving one request. The caller
gets an uncertain delivery result without `notSent`. A 100 ms connection
deadline reproduces the CI failure before the peer receives a request.
