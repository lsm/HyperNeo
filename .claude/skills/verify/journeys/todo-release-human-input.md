# Keep finished workers with newer human input

Run the isolated daemon with a synthetic Claude Desktop helper and transcript files.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/todo-release-human-input.ts verify
```

The real driver refresh should archive only workers with verified absence of
human input after finish. A worker with newer typed input stays open, including on a retry of a
failed archive. The fixture also adds human input while the Desktop helper
starts and omits another worker's transcript. Both sessions must stay open on
the first refresh. Restore the missing transcript and check that the next
refresh archives the worker once it can verify the transcript.
Check the public work status and the helper's archive count in `observed.json`.
The same daemon also checks that Codex Desktop and HyperNeo report human input
only after a synthetic typed input is added to their transcripts. The Codex
fixture includes a legacy routing message without recorded provenance.
The explicit human archive must still succeed. The synthetic helper stands in
for the native application. This journey makes no live Desktop changes.

The Claude Desktop and Codex Desktop fixtures put relevant rows before the
normal transcript tail. The quiet Claude Desktop session archives, while
an older human input or a malformed row keeps it open.

A failed work-status read also leaves release pending and retains the adapter's
reason so the operator can distinguish it from missing transcript coverage.
