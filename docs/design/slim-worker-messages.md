# Slim worker messages

Status: proposal. Design only; no code in this PR.

A worker's first message should be about its task. Today it is mostly
boilerplate. A 716-byte website task arrived as 13,597 bytes; a 1,038-byte
coding fix was recorded at 20,417 bytes before the Codex driver added 739
more, and its merge rule was cut mid-sentence. The human's bar: inflated starts
shrink by at least 70%; 1–2 KB around a short task is fine, 10x is not. The
task, every safety rule and every required check stay whole.

## Why it grows

1. **Enabled packs speak on every start.** `workerBrief`
   (`neo/todo-runner.ts`) calls each enabled pack's `workerContext()` with no
   todo. Delegation returns its whole manual and all preferences, computer use
   its whole desktop guide: 6,448 bytes on a task with no desktop app.
2. **Prose matching adds merge rules.** The first pack with `workGoal`
   (coding) scans the assembled text for repo names, so a read-only reference
   or an output path pulls in merge policy.
3. **Layers repeat each other.** Runner, coding rules, goal, blocker, files
   and the reply suffix each restate reporting, polling, checkout and
   escalation.
4. **The tail wins over the task.** `withTail` (`neo/driver-work.ts`) slices
   the front, which holds the task, to fit the 20,000-unit limit.
5. **Review imports a whole workflow.** `neo.coding.assign` sends the full
   reviewer or QA contract (58,518 or 41,717 bytes) and then overrides half of
   it.

## The rule

The todo start message is built by one pipeline, `neo.todo.worker-message`,
inside the existing dispatch. An effect step reads the facts once (the todo,
its check, target adapter, pack outputs, memories, identity); a pure step
joins sections in a fixed order (markers, task, the rest) and counts UTF-8
bytes and UTF-16 units. Sections are chosen from recorded facts, never from
the task's wording. Text lives in Markdown under `packages/prompts/src`; code
keeps only JSON, IDs, routing tags, escaping and selection.

No new pack hook is added. The existing hooks gain the todo as an argument
where they need it. Review, Verify and plan check keep their own pipelines;
only their templates change.

The task is never cut. If the joined message exceeds the transport limit, the
start fails before sending, with a size reason, so Neo can move long material
into a file.

## Required sections

These are never dropped to meet a budget.

- **Markers**: dispatch marker and delivery ID, which receipts and recovery
  parse.
- **The task**, verbatim.
- **Check**: done-when, plus the owning pack's check instructions, plus the
  core line for a legacy evidence check (`workerBrief` today).
- **Reply and blocker** (`neo/work/reply.md`), about 750 bytes with the
  todo ID filled in. The route line follows one fact, `repliesByCommand`
  for the adapter. A worker with `hyperneo-operations` gets:

  ```text
  Report milestones with report {kind, text}; kind is done, blocked,
  question or failed. For a human decision use kind question with
  question {title (≤80 chars), options (2–6, ≤80 chars each),
  language: en | zh-Hans}, then stop and wait. Coordination questions
  omit question. If report is missing or cannot find your assignment,
  send the same with message.send to the sending Neo and
  todoId: "<todo id>" inside question.
  ```

  A command-adapter worker gets the same rules with the command instead:
  `hyperneo send <Neo> --kind question --question '{"todoId":"<todo id>",
"title":…,"options":[…],"language":"en"}' <text>`. Both add:

  ```text
  Never poll or sleep; end the turn while waiting.
  When blocked, the last line is exactly one of:
  Blocked (environment): <what failed>
  Blocked (needs_human): <what only the human can do>
  Blocked (waiting): <PR URL> [<PR URL> ...]
  Waiting resumes the todo after every listed PR merges.
  ```

  The schema matches `WorkerReport` (`operations/mcp-server.ts`) and the
  `question` field `message.send` already accepts with `todoId`
  (`messaging/message-send.ts`); either route stages the question and holds
  the todo. `hyperneo send` cannot carry `question` today
  (`cli/src/session-cli.ts` only has `--remaining`), so step 6 adds
  `--question`. `workReplyInput`'s CLI line stays as it is, since
  `replyMessageBodyLength` parses it. The blocked lines match
  `parseNeoWorkerBlocker` (`neo/worker-blocker.ts`); space-separated PR URLs
  go to the coding pack's `fromWorkerReport` (`todo-prs.ts`).

- **Preferences**, for every worker: the six current values with one line of
  meaning each, the conservative default when unconfigured, CAPTCHAs belong
  to the human, and payments, sends, bookings, account changes and outside
  deletions stop for the human. Permission is never read from the task's
  wording. Without desktop apps this is the short
  `neo/packs/delegation/worker.md`, about 450 bytes: such a worker has no
  desktop call to put in `question.action`, so it hands the final step to the
  human. With desktop apps on any adapter, the worker gets today's full
  delegation guide and the computer-use worker guidance, which carry the
  `question.action` card procedure; only the local HyperNeo template path
  swaps them for its own profile, as today.
- **Memories**: recall is unchanged. The same query (title and
  instruction), the same three memories of up to 500 characters, on every new
  start including a redispatch to a new session. A send to an existing
  session already carries them. Memories count as content, like the task, not
  as added bytes. Tightening recall is a separate change, with the human told
  first.

## What each kind gets

| Kind                  | Sections beyond the required ones                                                                                                    | Added-byte budget |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------: |
| Ordinary              | ownership, artifact and folder note; attribution only when the owning pack publishes                                                 |             2,000 |
| Coding change         | one checkout-and-verify section, short coding rules, the writable repo's merge gate (`codingTodoRepository`), PR events, attribution |             3,700 |
| Desktop apps          | full delegation guide and computer-use worker guidance, or the template profile on local HyperNeo                                    |   today's, pinned |
| Continue, relay, wake | marker, the delta or trigger, sender or receipt                                                                                      |         no growth |
| Review, Verify        | exact PR and head, scope, acceptance, stage rules, verdict route, stale-head rule                                                    |             4,000 |
| Plan check            | plan and step facts, coverage test, checks, receipt format                                                                           |             1,100 |

The kind budgets count the added sections beyond the shared required ones
(dispatch and delivery markers, task, memories, check, reply and human
preferences), including adapter and driver additions; each shared section is
byte-pinned separately. Review and Verify budget their stage briefs.

## Before and after

Final delivered bytes. Before: measured sections of two real starts. After:
targets the PR 1 pin measures at each step.

**Website task** (ordinary, Claude):

| Section                             |     Before |                After |
| ----------------------------------- | ---------: | -------------------: |
| Dispatch and delivery markers       |        120 |                  120 |
| Runtime identity and PR copy rules  |        477 | 0 (does not publish) |
| Delegation manual and preferences   |      2,521 |                  450 |
| Desktop guide                       |      3,927 |                    0 |
| Recalled memories                   |      1,086 |                1,086 |
| Task                                |        718 |                  718 |
| Operations and human-question prose |        851 |         merged below |
| Blocker, milestones, no polling     |      1,950 |    1,000 (888 HyperNeo) |
| CLI reply route                     |        351 |                  351 |
| Ownership, done-when, remaining     |        209 |                  209 |
| Artifact sharing and folder rules   |        955 |                  437 |
| Repo merge policies                 |        432 |                    0 |
| **Total**                           | **13,597** |     **4,371 (−68%)** |

**Coding fix** (Codex):

| Section                               |          Before |            After |
| ------------------------------------- | --------------: | ---------------: |
| Dispatch marker                       |              66 |               66 |
| Attribution                           | A, not captured |              200 |
| Checkout and verify, twice            |           1,889 |              400 |
| Delegation and desktop                |           6,448 |              450 |
| Recalled memories                     |           1,100 |            1,100 |
| Task                                  |           1,040 |            1,040 |
| Numbered coding rules                 |           3,408 |              450 |
| Merge guidance and partial merge rule |           2,956 |              400 |
| PR events                             |             398 |              200 |
| Ownership, done-when, remaining       |             209 |              209 |
| Artifact sharing and folder rules     |             953 |              435 |
| Blocker, milestones, no polling       |           1,950 |            1,000 |
| Codex driver addition                 |             739 |              405 |
| **Total**                             |  **21,156 + A** | **6,355 (−70%)** |

A is the attribution the Codex adapter adds (`withWorkerProvenance`), not in
the recorded row; PR 1 measures it, and it only raises the "before". The
percentages use 21,156. Ceilings, task plus memories plus budget: website
3,804 bytes (−72%), coding 5,840 bytes (−72%). Coding review (measured in
step 12, shortened in step 10): 1,093 bytes of delivery, provenance and
worktree facts plus a 3,809-byte brief, 4,902 bytes against the 61,908-byte
baseline (−92%). Coding Verify (measured in step 13, shortened in step 10):
1,400 bytes of delivery, provenance, worktree facts and Codex driver text
plus a 3,876-byte brief, 5,276 bytes against the 45,895-byte baseline (−89%).
The brief's head lives only in the per-round kickoff, so a reused sandboxed
clone's stage contract file never pins a stale round's SHA.

Per-step deltas below are the differences of these rows, so they sum to the
totals: website 13,597 − 5,998 − 432 − 1,801 − 518 − 477 = 4,371; coding
21,156 + A − 5,998 − 950 − 518 − (A − 200) − 5,992 − 333 = 7,565. Markdown
sizes are estimates: each PR pins the measured value, and if it differs it
updates these rows and the later pins in the same PR.

## Build steps

Each PR works alone on `dev`, runs the PR 1 script and puts the per-section
bytes for both samples in its body. Pins change only in the PR that changes
the bytes.

1. **test: pin final worker messages.** Fixtures for website, coding on
   Codex (with driver and attribution), desktop template, review, Verify,
   plan check, continue and wake run through the real dispatch and adapters.
   A script prints UTF-8 bytes per section and UTF-16 units against
   `WORK_MESSAGE_MAX`. Also pins a desktop-app todo on Claude and on Codex,
   a question report with a failed `report`, and a multi-PR waiting reply.
   Estimate: 1 file, 60 lines, 280 test lines. Measurement: the "before"
   columns, including A.
2. **fix: never slice the task.** `withTail` and the slices in the runner
   (start, existing-target send and proceed) stop cutting text. A message
   over `WORK_MESSAGE_MAX` (20,000 UTF-16 units of reply body, as
   `MessageSchema` checks it) fails the start with `message_too_large` and
   both counts, before any send. No section classes needed. Estimate:
   2 files, 50 lines, 60 test lines. Measurement: sized against the
   joined message, not the task: a CJK task that makes the reply body exactly
   20,000 units arrives whole, one unit more refuses; samples unchanged.
3. **refactor: one pipeline for the start message.** Wrap today's steps in
   `neo.todo.worker-message`: the effect step calls the existing hooks and
   recall in today's order; the pure step only joins their strings.
   Estimate: 2 files, 150 lines, 40 test lines. Measurement: byte-identical.
4. **feat: pack context follows the todo.** `workerContext(todo)` (one
   caller, the runner). Without desktop apps, computer use
   returns nothing and delegation the short preferences section; with them,
   both return today's text unchanged on every adapter. Estimate: 4 files,
   60 lines, 60 test lines. Measurement: website −5,998, coding −5,998,
   desktop-app pins unchanged.
5. **fix: merge context from the writable repo.** The coding pack's
   `workGoal` and `workerBrief` read policy for the repo
   `codingTodoRepository` (`todo-prs.ts`) resolves from recorded facts: the
   todo's or ask's project repo, an issue or PR in the check, a named
   repository or the start place's remotes. Normal `pr_merged` checks start
   with empty params, so the check alone is not enough. When nothing
   resolves, one line tells the worker to ask Neo for the merge gate before
   merging; task prose is never scanned. Non-coding todos get core
   `withWorkGoal`. PR notifications keep their own lookup. Estimate: 3 files,
   40 lines, 80 test lines, including a `pr_merged` todo with empty params.
   Measurement: website −432.
6. **feat: `hyperneo send --question <json>`.** Mirrors `--remaining` and
   maps to `message.send`'s existing `question` field, so a command-adapter
   worker can stage a human question. Estimate: 2 files, 20 lines, 40 test
   lines. Measurement: none; a CLI question holds the todo and wakes Neo.
7. **refactor: one reply section.** `reply.md` replaces the runner's inline
   report prose and the milestone and polling text of `blocker.md`. Tests
   drive each blocked form, two waiting PR URLs through the coding wait
   parser, a question report, the `message.send` fallback after a failed
   report on HyperNeo, `--question` on Claude and Codex and a legacy evidence
   check. Estimate: 3 files, 40 lines, 100 test lines. Measurement (step 7):
   website −1,801 (7,315 → 5,514 B), coding −1,801 (17,619 → 15,818 B);
   the reply section measures 1,000 B on Claude/Codex and 888 B on HyperNeo.
8. **refactor: shorten goal and folder notes.** `goal.md` and `files.md`
   collapse into ownership plus one artifact and folder note. Estimate:
   3 Markdown files, 20 lines, 20 test lines. Measurement (step 8): website
   −518 (5,514 → 4,996 B), coding −518 (15,818 → 15,300 B).
9. **fix: attribution only when publishing.** The runner sets
   `provenance` from the owning pack instead of for every start; shorten the
   provenance fragments. Estimate: 4 files, 30 lines, 30 test lines.
   Measurement: website −477, coding −(A − 200).
10. **refactor: one coding section.** Merge the worktree brief with the
    rules' checkout copy, shorten `worker-rules.md`, render only the writable
    repo's gate from `goal-merge.md`, shorten PR events. Estimate: 6 files,
    120 lines, 60 test lines. Measurement (step 10): coding −5,992
    (15,300 → 9,308 B after step 8); the four coding sections total 2,717 B
    (541 brief, 889 rules, 1,040 merge, 247 PR events); review 5,316 → 4,902 B
    and Verify 6,023 → 5,609 B. Follow-up sends prepend the same worktree
    brief so a reused worker keeps the checkout and verify-skill gate.
11. **refactor: shorten the Codex driver text.** Keep only the shell-wait
    and wake lines; drop the per-start PR-link pruning hint, which is not a
    safety rule and is not covered by `reply.md`. Estimate: 1 Markdown file,
    10 lines, 10 test lines. Measurement (step 11): Codex driver addition
    738 → 405 B; coding 9,308 → 8,975 B (−333 B) and Verify 5,609 → 5,276 B.
    The pin test asserts every kind's added-byte budget (ordinary 618 ≤ 2,000,
    coding 3,593 ≤ 3,700, review 3,809 ≤ 4,000, Verify 3,876 ≤ 4,000, plan
    check 858 ≤ 1,100; desktop, continue, relay and wake pinned) so growth
    fails CI.

Other send paths, each justified by its caller:

12. **feat: a review brief.** `neo.coding.assign` (`assign-operation.ts`)
    sends `REVIEWER_SYSTEM_CONTRACT` and inline overrides through
    `work.start`; a short `coding/review.md` replaces both. The full
    contract stays for its own agent. Estimate: 2 files, 80 lines,
    60 test lines. Measurement: 62,190 → ≤5,122.
13. **feat: a Verify brief.** The same operation sends `QA_SYSTEM_CONTRACT`,
    and `prepare-execution.ts` writes it with an inline override into the
    stage contract file; a short `coding/verify.md` replaces both. Estimate:
    3 files, 80 lines, 60 test lines. Measurement: ≤ facts + 4,000, and the
    stage file counted as a mandatory first read.
14. **refactor: plan check text in Markdown.** `neo.plan.check` calls
    `neoPlanCheckBrief` (`todo-follow-up.ts`), whose rubric, reporting and
    retry prose is inline. Byte-neutral; done for the Markdown rule.
    Estimate: 2 files, 40 lines, 20 test lines. Measurement: within ±50.

Audited and unchanged: continue (421 bytes, marker plus Neo's text), the
scheduled wake wrapper (`session-schedule-delivery.ts`, one tag) and the
Claude relay (already `claude-desktop-relay.md`, 402 bytes). The PR 1 pins
keep them from growing. Root Neo and Front are system prompts, not
deliveries; trimming them needs its own design.

## Sign-off checks

On the shipped tree, per adapter (Claude, Codex, HyperNeo, remote): final
delivered bytes per section, a CJK task, a replaced worker, a remote sender,
a desktop approval, a blocked reply, a question report, exact PR and head, a
stale head and receipt recovery.
