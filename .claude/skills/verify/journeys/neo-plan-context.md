# Retain open plans through snapshot indexes

Use SKILL.md shared pinned runtime, dependency and resource setup. From the
owned checkout, run this metadata-only proof with the shared wrapper.

```bash
bash .claude/skills/verify/proof-run.sh /absolute/evidence-directory \
  .claude/skills/verify/neo-plan-context.ts verify
```

It owns a fresh keyless NODE_ENV=test daemon on a random port excluding 8399/8499,
a synthetic local RPC client and the actual agent MCP handler. It seeds 12 local
asks, 480 unfinished steps and 12 questions, with no domain checks or configured
domain client. A refusing executable records any attempted domain-client call.
No provider or model turn is needed for this data-projection slice.

The ordinary RPC snapshot contains all 12 owners. The agent MCP snapshot retains
all 12 open owners with card summaries and open questions. Snapshot text has no
byte budget. Instrumentation must observe zero target-table reads on the main
connection during both snapshot and gateway plan reads. The new read must
return 12 asks, 480 family steps and 12 questions. The fitted digest must keep all
12 headers, naming neo.matter.read and each owner's id for omitted steps. A full
compact-source digest includes the last owner and an unchanged prompt emits no
context. Any domain-client invocation fails the proof.

The same run seeds five Neo-owned inputs. One is answered by a Neo publication
that replies to it, one by a card reply that records it in
`cardReply.sourceMessageIds`, one only by the front desk's handoff
acknowledgement (`publishedBy: "front"` carrying `producerInput.messageId`),
and three are not answered at all: a short message, a 20,000-character one, and
one stored with `eligible = 0` and no owner, which is how a human input is
recorded while fast replies are off. The
front acknowledgement is not Neo's answer, so `planContext` must return the
front-acknowledged id together with the three unanswered ones, newest first,
with the short one's text intact and the fast-replies-off input included. The compact-source context and the real
`SessionStart` hook in compact mode must contain those four ids and omit the two
Neo-answered ones; a startup-source context must omit every one. A plan read
without the compact flag must not carry the unanswered list at all, so per-prompt
reads skip that scan. The section itself is bounded: entries are capped at 2 kB,
the section including its heading and overflow line at 8 kB, newest entries are
kept, and anything left over is announced with a pointer to
`neo.conversation.read`.

The run also seeds two settled asks opened now with Neo's picks `kids` and
`Kids`. The compact `SessionStart` context must carry one line
`Topics used in the last 30 days (asks open or settled): kids 2` (either
spelling), read on the reader with zero main-thread target reads.

Before the fix, run the identical helper in before mode on the baseline. It must
fail the real MCP open-owner assertion, retaining observed.json with the smaller
owner list. The wrapper saves evidence and removes the temporary daemon data
when the helper exits, including failure. The helper closes the client transport, clears its hub and closes the daemon
in finally. Unit command tests retain their portable inline gateway seam; this
isolated native daemon proves actual worker execution. Inspect run-status.json rather than trusting a PASS line alone.

Mandatory owner headers take priority over the requested budget when even the
headers alone exceed it. Unit tests pin this floor as well as UTF-8 byte sizing,
question counts, prerequisite/hold readiness, change-only context and closures.
The same proof also seeds a legacy two-generation family. The gateway must
return each step once. The fitted per-turn plan digest must retain some step details
within its byte budget. Detail admission measures the serialized objects and
array separators, including the omission guidance, rather than digest text.
Run snapshot-index, ask-entry summaries, the refusal-catalog audit
and the storage reader-worker regression, then
check:neo-pack-imports and check:db-main-thread. New core files contain no domain
vocabulary. Per-turn SDK delivery and streaming-hook behavior belong to 7-B.

The real `SessionStart` and `UserPromptSubmit` hooks run against the daemon's
reactive database proxy with a legacy display timestamp older than 30 minutes
and Neo-owned steps available. Compaction retains open plans and unanswered
messages. A synthetic completed turn omits a reply, so the next prompt still
points Neo to that message. Both hooks omit the legacy turn list and leave its
display timestamp unchanged. See `compactContext`, `promptContext`, `priorShow` and `shownAt` in
`observed.json`. The turn-beat journey proves the round still delivers the
steps.
