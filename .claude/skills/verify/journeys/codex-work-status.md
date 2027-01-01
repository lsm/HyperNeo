# Codex work status from live facts

Use the shared metadata-only isolated daemon setup in SKILL.md. The helper needs
no model, provider or Codex app.

```sh
bash .claude/skills/verify/proof-run.sh \
  /absolute/fresh/evidence-directory .claude/skills/verify/codex-work-status.ts
```

Pass `--large-turn` after the script path to check the bounded rollout scan
with large tool outputs. `work.status` must still report the held turn as busy.

A synthetic Codex app-server lists one loaded thread whose rollout has an open
turn, and holds the observer's first `thread/resume`. Over `operation.invoke`
the daemon must:

- refuse `work.status` with `busy` while the resume is held, and list the
  thread as `running` in `work.find`;
- read `needs_you` once the resume settles a waiting turn, with `work.find`
  showing `needs_you` and a `lastActivityAt` above the thread time, and
  a generic `answerInApp` question with a daemon timestamp and a zero wait stamp;
- show a command approval the app-server then asks as `waitingFor`
  (`Approve command: ...`, cut to 200 characters) while keeping the same question;
- keep the question and its stamp across a reconnect where another prompt
  arrives and resolves before the original is replayed, and across overlapping
  prompts;
- advance the stamp and the listing's `lastActivityAt` when fresh prompts
  follow resolutions between reads, while keeping the question id, and retain
  the advanced stamp across another reconnect;
- retain the stamp when the observed prompt resolves before a reattach or
  reconnect and the next attachment settles as waiting. The old resolution and
  the new request are in different attach generations;
- read `running` without a question after the wait clears, then advance the
  stamp on a new settled wait in the same turn, both with and without a
  reconnect between the settled reads;
- read `done` once the turn completes, though the rollout still shows it open.

The isolated Neo follows the same thread from a todo anchored after the first
settled wait. Its first refresh queues one native prompt wake. Relay that wake
at mailbox handoff through `neo.question.ask` and observe an open card. After
two prompt boundaries between reads, refresh once. Observe just the latest
boundary being considered and dropped as covered, with the original card and
mailbox count unchanged. Relay the later boundary with different wording and
observe the same card ID, text and options.

Observe another boundary while the wake is held. As the signed design
requires, the same turn still retries the stored event. Answer the card with
`neo.question.answer` while Codex waits. With the same synced worker row,
the next refresh sends the held event unchanged. The next status read sends
a distinct wake for the newer boundary.
Try relaying after the next reattach starts while its resume is held. The
relay refuses while status reads `busy`. When the resume settles, inject
one failed status call and observe another retryable refusal. The same stage
can then open a new card.
Make Neo unavailable on a later wait while the synced row shows new activity
and the direct status still shows `needs_you`. The ladder starts a fresh
incident. Restore Neo and interrupt once after mailbox handoff. The original
event is sent again with the same identity and adds only one mailbox entry.
The helper also refreshes once while Neo remains unavailable and confirms that
the unchanged worker row still retries the stored event.

Finally let the synced row look idle long enough for redispatch. The synthetic
Codex peer acknowledges the stop request and still reports `needs_you`. Neo
observes a stalled todo with its original worker. When Neo becomes available,
refresh replays the staged wake through the unchanged worker row and relay
still opens its linked card. Repeat with `--refuse-stop` after the helper path
and a fresh evidence directory to verify the same outcome when Codex refuses
the stop request.

The helper pauses relay after reading its source. While it waits, the runner
sees settled `running` and clears the stage. The relay must refuse with
`no_worker_question` when it resumes. In the reverse order, pause the runner's
status read, commit the card through relay, then release the settled read.
The runner must retire that card.

After the Codex turn ends, relay a staged prompt for it through the todo
route and then through a cached session notice. Both replies must be
`no_worker_question`, with no new card. The watcher notice is seeded by the
helper.

Repeat with `--confirm-stop` and a fresh evidence directory. Codex confirms
that the old turn is done, and the runner must clear the stage before it
dispatches. The helper supplies the replacement worker receipt at the
`work.start` boundary. Relay for the reassigned todo must refuse.
Repeat with `--race-stop` to stage a new boundary during confirmation. The
todo stays with its worker, preserves the newer stage, and reports that the
stop was confirmed and the stage changed.

`codex-work-status.json` records the RPC reads, app-server traffic, attention
outcomes and relay result. Without the due gate, Neo misses the pre-anchor wait.
Without staging before delivery, the relay at handoff finds no staged question.
Without stored replay, acknowledging the first card leaves the mailbox at one
wake.

## Session watcher

Run the same helper with `--watch` and a fresh evidence directory. The
watcher takes a baseline of the unassigned thread while the resume is held.
After it settles, watch approval A emit a `neo.session.notice` over the
daemon socket with wait 0. Resolve A and send approval B within the same turn,
without a watcher refresh between them. The next refresh must emit one more
notice with the same question id and a new wait. A further refresh on B must
stay quiet. Relay the real session notice through `neo.question.ask` as Neo
and confirm the card opens. The helper records both socket notices and the
relay result in `codex-work-status.json`.
