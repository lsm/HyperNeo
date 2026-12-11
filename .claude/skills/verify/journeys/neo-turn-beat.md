# Neo is woken when a step joins its list and every 30 minutes after, and the human gets a card after a day

Use shared isolation and cleanup in `../SKILL.md`. This proof boots one fresh
synthetic daemon on an ephemeral loopback port with the job processor stopped,
so no model, provider, browser or external HTTP is used.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory \
  .claude/skills/verify/neo-turn-beat.ts
```

The helper seeds ten steps with no instruction or worker on a synthetic Neo
session and runs the real sweep (`NeoService.sweepPacks`) twice at each time,
with a controlled clock. More than five steps at once, steps waiting five
minutes and second reminders go to a clone of Neo; the helper ends each clone
after the sweep. A list below is a round sent to Neo or to its clone. Observe `neo-turn-beat.json` and the mailbox queue:

- the prompt context (the path the `UserPromptSubmit` hook uses) omits the
  turn list. The sweep right after starts one clone with all ten steps, and Neo is
  not woken;
- ten minutes later nothing new;
- a step that fails at 12 minutes is woken at 14 minutes with a new list that
  records zero previous tells;
- at 30 minutes the original ten steps repeat. The newly failed step follows
  its own 30-minute deadline;
- a removed step is gone from the next list;
- just before one day no card; at one day each step still on the list that
  Neo was woken for at least twice has one human card naming the step and its
  reason, with one button. The card leaves Neo responsible for the step.
  The round 30 minutes later still names all ten;
- after the human answers every card, a later sweep opens a card only for the
  step that newly reached one day, never a second card for the same step;
- a started step whose worker went idle joins the list, is woken twice, and
  gets its card at one day, and the real
  todo runner does not park it on that card;
- three hours after completion, an open finished ask and a finished todo
  missing its follow-up appear on the same list. Both return 30 minutes later,
  each gets one card after a day, and settlement or adding the dependent todo
  clears the corresponding entry;
- when the dependent todo finishes, the same ask gets one new card after a
  fresh day of waiting. The retired follow-up card stays in the history;
- if the last live todo is removed from an ask whose other todo finished days
  ago, the wait starts at removal and the first human card comes one day later,
  after two wakes.

No per-step wake arrives beside the list. This proof does not show a model
turn consuming the list.
