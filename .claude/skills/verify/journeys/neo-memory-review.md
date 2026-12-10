Run the nightly review on an isolated daemon with a fresh database and a loopback
model server. The daemon receives its loopback test credential through RPC.

```bash
bash .claude/skills/verify/proof-run.sh <absolute-evidence-directory> .claude/skills/verify/neo-memory-review.ts
```

The proof drives the production scheduler before and after 03:00 Eastern and
observes native SDK turns. It reads the date-keyed morning reports over the
public WebSocket operation and retains their full Markdown files. It covers a
normal day, an over-long report that is refused and then shortened in the same
turn, an empty day in Chinese, details kept behind the short message, a failed filing that rolls back before retry, a daemon
restart during a turn, structured refusal when root Neo tries to file for a
child, refusal of a second publication, and a retry
limit after two turns end without filing. A saved `model-routing` route for the
`nightly-review` kind at effort `max` is then used: the report names the route
and its thinking level, and the review's model request carries thinking at max. It verifies that earlier unreviewed
evidence reaches the next brief while its report still covers one date. A
synthetic database trigger fails
child creation so the proof can verify that the next scheduled attempt still
files once. It checks the nightly brief separately by comparing the original
and retry model inputs.

Check the wrapper exit code, `scheduler-review.json`, the seven Markdown files and
the seven `*-message.json` files holding what the human reads. Model responses are scripted and the inputs are synthetic.
