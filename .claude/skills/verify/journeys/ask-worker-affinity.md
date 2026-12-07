# Same-matter free-worker reuse

Use SKILL.md's pinned runtime, resource check and synthetic-home wrapper.

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/ask-worker-affinity.ts
```

The helper owns an isolated daemon on an ephemeral loopback port, stops its job
processor and invokes the real core todo-add/start operations. A synthetic pack
supplies exclusions through workerStartExclusions. Its dispatch reaches the real
work.start pipeline with adapter effects replaced by deterministic workers that
confirm compaction before reuse.
Candidate availability and ranking facts come from the production DB reader.
No native worker, model turn, provider key or external service is involved.

Require ask-worker-affinity.json to show the latest same-matter worker receiving
the follow-up, a busy latest worker yielding to another free worker on that
matter, an author excluded before independent review, a new worker for a new
matter even when workers of other matters are free, and one new worker when no
candidate is idle. Every started todo must have its expected binding, `askId`
receipt, doing state and one recorded delivery input. Reused workers must
compact before receiving the follow-up. The helper closes its daemon in finally.
The wrapper retains evidence and removes the temporary HOME/data. Native client behavior is covered
by existing adapter journeys, independently of this selection proof.

The helper records a synthetic human approval before adding fixture todos.
Use new-work-source.md to verify approval through the human RPC.
