# A follow-up for a todo that never starts fails after 30 minutes

Use SKILL.md's isolated proof wrapper with a fresh evidence directory.

```sh
bash .claude/skills/verify/proof-run.sh "$EVIDENCE" .claude/skills/verify/worker-input-start-window.ts
```

The helper boots one synthetic daemon with a manual-mode root Neo. It opens an
ask with one approved todo that is never started, so it has no bound worker. It
queues a follow-up for it the way `neo.todo.continue` does.

Observe `observed.json`:

- inside the 30-minute window the input stays pending with the reason "Waiting
  for the worker to start or an earlier input to finish." and no outcome;
- after the helper ages the input by 31 minutes, the input settles with a
  `notSent` failure saying the worker did not start within 30 minutes;
- the root Neo holds one `todo.input_failed` note for that todo carrying the
  same text, and its job settles.

Before the fix the input stays pending with no deadline and Neo hears nothing.
Inputs queued for a worker that is already bound keep their existing waits.
