# Question cards follow checked facts

Use shared SKILL.md setup and the guarded metadata-only wrapper:

```sh
bash .claude/skills/verify/proof-run.sh /absolute/fresh/evidence-directory .claude/skills/verify/question-retire-when.ts verify
```

The helper owns a real isolated daemon with a fresh HOME/data directory and an
ephemeral non-8399 port. It refuses external HTTP and GitHub, configures no
provider, and stops background processing before seeding synthetic work. A
startup observer captures the actual Neo service without replacing its checks,
retirement, delivery or public operation handlers.

Observe real WebSocket `neo.question.ask` receipts: an unlinked card without
retireWhen is refused with a clear message. A linked legacy todo with no check also requires an explicit condition. A
supplied already-done todo cannot
silently turn that request into an unchecked unlinked card. Unknown packs, unsupported kinds and malformed params are refused through the
same pack policy as todo checks. A deferred coding check without PR URLs must return its pack warning in the actual question receipt; retire that synthetic warning card explicitly before the fact/hold proof. With explicit
`retireWhen: {pack, kind, params}`, the same request opens an unlinked card and
blocks a waiting todo. Run the actual pack sweep: the missing evidence file
leaves that card open and the hold intact. Create the synthetic file and sweep
again. `neo.question.get` and `neo.matter.read` must show retirement with the check's
evidence, no fabricated human answer, and a released todo. The checked
retirement holds a P4 notice for Neo in the same write. Inject a held-note
write failure and observe the card and todo hold roll back together.
Remove the fault and sweep again to commit the retirement and its notice.

Force the first preference notice write to fail. The save fails and the
setting stays unset. Remove the fault, retry the same setting through the
human RPC, then save a second value and repeat that save. The RPC reader
shows the current value and human provenance.
Neither the preference changes nor the retirements wake Neo alone. Hold a
P1 event and read the resulting input through `session.messages.byStatus`.
Both preference transitions and both checked retirements appear once under
P4. A legacy pending retirement notice still reaches the session on its own.

Keep `observed.json`, `receipts.json`, `proof.log` and the wrapper's real exit
status. Focused tests cover linked-check defaults, explicit overrides, failed
reads, concurrent sweeps, changes during a read, release/notice rollback and queued-notice persistence across restart.
An unlinked question on a matter uses the pack's existing check with
`{readOnly: true}`. A standalone question uses the pack's standalone check when
available. The focused suite checks that a matter-only pack leaves it open and
that a named pull request can retire it. Coding projects claims in memory and keeps its existing PR
ownership and session-window filter. A linked default cannot retire on another
todo’s PR or one outside its window; an explicit condition can read its named
PR facts without changing the real todo’s check or claims.

For the standalone support slice, run the same wrapper with
`.claude/skills/verify/neo-standalone-question-support.ts` in a fresh evidence
directory. The fixture records the session-owned card and its served input
directly, ahead of the chat wiring. Both public file operations must return
the attachment bytes and refuse altered references. The first sweep leaves
the card open. After the evidence file appears, the next sweep retires the
card and queues exactly one notice. Retain the JSON receipt and wrapper status.

This is daemon/operation proof. It does not claim browser layout, provider or
live-database verification. The helper closes its WebSocket and daemon in
finally; the wrapper retains evidence before removing synthetic data.

Add `--pending-approval` after `verify` to observe a desktop approval on a todo
whose evidence file already exists. Two rounds of the todo check and pack sweep
must leave the card open and the todo waiting. Decline the card through the
answer RPC and run them again; the todo then completes. No desktop host is involved.
