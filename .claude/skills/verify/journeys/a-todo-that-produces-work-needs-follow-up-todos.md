# A todo that produces work needs its follow-up todos before its ask ends

Use the shared metadata-only isolated setup in SKILL.md. No model, provider,
GUI or external service is needed. Set PROOF to
`.claude/skills/verify/todo-follow-up.ts`, create a fresh RUN and execute it
under `env -i` with NODE_ENV=test, a private HOME and HYPERNEO_DATA_DIR.
When running from a Git archive, pass its commit SHA before the run directory
to label the evidence.

The helper starts an isolated daemon on an ephemeral non-8399 port and seeds
two finished asks on one synthetic Neo session. One ask has a finished todo marked
`producesFollowUp`, a removed dependent, and a later unrelated finished todo;
the other has an ordinary todo. Both have an ended legacy
wake turn, so auto-settle may take them.

Observable results, each asserted:
- after one real `refreshDriverWork` tick the ordinary ask is `done` and the
  plan ask stays `open`;
- two real pack sweeps queue one turn list naming the todo that needs a
  follow-up. See `neo-turn-beat.md` for the repeat and escalation;
- `neo.matter.settle` with status `done` on the plan ask is refused with
  `follow_up_missing`, and accepted once a non-removed dependent exists.

Retain `evidence/result.json`. The daemon is closed in finally.
