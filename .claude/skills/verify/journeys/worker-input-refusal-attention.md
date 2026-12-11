# A refused todo follow-up reaches Neo as a round line

Use SKILL.md's isolated proof wrapper with a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/worker-input-refusal-attention.ts
```

The helper boots one synthetic daemon with a manual-mode root Neo. It opens an
ask with two todos, one doing and one done. Each todo is bound to a missing
HyperNeo worker. It queues a follow-up for each todo the same way the daemon
queues its own follow-ups. It also sends a pull request merge notice with no
todo to another missing worker through `NeoService.sendToRef`, the path the
coding pack uses to tell old owners about a merge. All three deliveries are
refused.

Observe `observed.json`:

- the root Neo gets one `# Neo attention round` message. Its `P2 · Progress`
  section has a `todo refused-open-todo` group, and the line names the worker,
  the input and the refusal;
- the refusal for the done todo is dropped and appears nowhere;
- the refusal of the daemon notice never reaches Neo;
- no Neo user turn carries the refusal text by itself.

Before the fix, the same helper fails: the root Neo receives both refusals as
bare user turns with no sender and no todo.

Other inputs that have no todo, including request replies and scheduled wakes,
still send their refusal to the originating Neo as a `blocked` message. `worker-input-delivery.md` covers those.
