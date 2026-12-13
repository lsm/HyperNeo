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
- **Reply and blocker** (`neo/work/reply.md`), about 450 bytes:

  ```text
  Report milestones with report {kind, text}; kind is done, blocked,
  question or failed. For a human decision use kind question with
  question {title (≤80 chars), options (2–6, ≤80 chars each),
  language: en | zh-Hans}, then stop and wait. Coordination questions
  omit question. Never poll or sleep; end the turn while waiting.
  When blocked, the last line is exactly one of:
  Blocked (environment): <what failed>
  Blocked (needs_human): <what only the human can do>
  Blocked (waiting): <PR URL>
  ```

  The schema matches `WorkerReport` (`operations/mcp-server.ts`); the three
  lines match `parseNeoWorkerBlocker` (`neo/worker-blocker.ts`). When the
  report tool is absent, the existing CLI suffix from `workReplyInput` stays
  the one fallback route; it is not repeated in `reply.md`.

- **Preferences** (`neo/packs/delegation/worker.md`), about 450 bytes, for
  every worker: the six current values with one line of meaning each, the
  conservative default when unconfigured, CAPTCHAs belong to the human, and
  payments, sends, bookings, account changes and outside deletions stop for
  an action card or the human. Permission is never read from the task's
  wording. Any worker can meet a sign-in or a form, so this reaches all of
  them; only the desktop procedure is limited to desktop work.
- **Memories**: recall is unchanged. The same query (title and
  instruction), the same three memories of up to 500 characters, on every new
  start including a redispatch to a new session. A send to an existing
  session already carries them. Memories count as content, like the task, not
  as added bytes. Tightening recall is a separate change, with the human told
  first.

## What each kind gets

| Kind                  | Sections beyond the required ones                                                                                                 | Added-byte budget |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ----------------: |
| Ordinary              | ownership, artifact and folder note; attribution only when the owning pack publishes                                              |             2,000 |
| Coding change         | one checkout-and-verify section, short coding rules, the writable repo's merge gate (`check.params.repo`), PR events, attribution |             3,500 |
| Desktop               | the desktop profile's procedure and full delegation guide, as the template path does today                                        |             4,000 |
| Continue, relay, wake | marker, the delta or trigger, sender or receipt                                                                                   |         no growth |
| Review, Verify        | exact PR and head, scope, acceptance, stage rules, verdict route, stale-head rule                                                 |             4,000 |
| Plan check            | plan and step facts, coverage test, checks, receipt format                                                                        |             1,100 |

Budgets count every byte the worker receives except the task, memories and
supplied facts (plan JSON, PR text, acceptance criteria), including adapter
and driver additions.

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
| Blocker, milestones, no polling     |      1,950 |                  450 |
| CLI reply route                     |        351 |                  351 |
| Ownership, done-when, remaining     |        209 |                  150 |
| Artifact sharing and folder rules   |        955 |                  200 |
| Repo merge policies                 |        432 |                    0 |
| **Total**                           | **13,597** |     **3,525 (−74%)** |

**Coding fix** (Codex):

| Section                               |       Before |            After |
| ------------------------------------- | -----------: | ---------------: |
| Dispatch marker                       |           66 |               66 |
| Attribution                           | not captured |              200 |
| Checkout and verify, twice            |        1,889 |              400 |
| Delegation and desktop                |        6,448 |              450 |
| Recalled memories                     |        1,100 |            1,100 |
| Task                                  |        1,040 |            1,040 |
| Numbered coding rules                 |        3,408 |              550 |
| Merge guidance and partial merge rule |        2,956 |              400 |
| PR events                             |          398 |              200 |
| Ownership, done-when, remaining       |          209 |              150 |
| Artifact sharing and folder rules     |          953 |              200 |
| Blocker, milestones, no polling       |        1,950 |              450 |
| Codex driver addition                 |          739 |              400 |
| **Total**                             |   **21,156** | **5,606 (−73%)** |

Any uncaptured attribution only raises the "before". Ceilings, task plus
memories plus budget: website 3,804 bytes (−72%), coding 5,640 bytes (−73%).
Coding review: 1,122 bytes of facts plus 4,000, at most 5,122 against 62,190
(−92%).

## Build steps

Each PR works alone on `dev`, runs the PR 1 script and puts the per-section
bytes for both samples in its body. Pins change only in the PR that changes
the bytes.

1. **test: pin final worker messages.** Fixtures for website, coding on
   Codex (with driver and attribution), desktop template, review, Verify,
   plan check, continue and wake run through the real dispatch and adapters.
   A script prints UTF-8 bytes per section and UTF-16 units against
   `WORK_MESSAGE_MAX`. Estimate: 1 file, 60 lines, 250 test lines.
   Measurement: the "before" columns.
2. **fix: never slice the task.** `withTail` and the slices in the runner
   (start, existing-target send and proceed) stop cutting text. A message
   over `WORK_MESSAGE_MAX` (20,000 UTF-16 units of reply body, as
   `MessageSchema` checks it) fails the start with `message_too_large` and
   both counts, before any send. No section classes needed. Estimate:
   2 files, 50 lines, 60 test lines. Measurement: a 20,001-unit task refuses,
   a 19,000-unit CJK task arrives whole; samples unchanged.
3. **refactor: one pipeline for the start message.** Wrap today's steps in
   `neo.todo.worker-message`: the effect step calls the existing hooks and
   recall in today's order; the pure step only joins their strings.
   Estimate: 2 files, 150 lines, 40 test lines. Measurement: byte-identical.
4. **feat: pack context follows the todo.** `workerContext(todo)` (one
   caller, the runner). Computer use returns nothing without desktop apps;
   delegation returns the short preferences section, and its full guide
   stays on the desktop template path. Estimate: 4 files, 60 lines,
   60 test lines. Measurement: website −6,000, coding −6,000.
5. **fix: merge context from the writable repo.** The coding pack's
   `workGoal` and `workerBrief` read policy for `check.params.repo` only and
   return core `withWorkGoal` for other todos. PR notifications keep their
   own lookup. Estimate: 3 files, 40 lines, 60 test lines.
   Measurement: website −432.
6. **refactor: one reply section.** `reply.md` replaces the runner's inline
   report prose and the milestone and polling text of `blocker.md`. Tests
   drive a blocked reply through `parseNeoWorkerBlocker`, a question
   report, the CLI fallback and a legacy evidence check. Estimate: 3 files,
   40 lines, 80 test lines. Measurement: website −2,351, coding −1,500.
7. **refactor: shorten goal and folder notes.** `goal.md` and `files.md`
   collapse into ownership plus one artifact and folder note. Estimate:
   3 Markdown files, 20 lines, 20 test lines. Measurement: website −814,
   coding −812.
8. **fix: attribution only when publishing.** The runner sets
   `provenance` from the owning pack instead of for every start; shorten the
   provenance fragments. Estimate: 4 files, 30 lines, 30 test lines.
   Measurement: website −477; coding attribution as measured by PR 1, down to 200.
9. **refactor: one coding section.** Merge the worktree brief with the
   rules' checkout copy, shorten `worker-rules.md`, render only the writable
   repo's gate from `goal-merge.md`, shorten PR events. Estimate: 6 files,
   120 lines, 60 test lines. Measurement: coding −7,101.
10. **refactor: shorten the Codex driver text.** Keep the shell-wait and
    wake lines, drop text `reply.md` now covers. Estimate: 1 Markdown file,
    10 lines, 10 test lines. Measurement: coding −339. The pin test then
    asserts the budgets, so growth fails CI.

Other send paths, each justified by its caller:

11. **feat: a review brief.** `neo.coding.assign` (`assign-operation.ts`)
    sends `REVIEWER_SYSTEM_CONTRACT` and inline overrides through
    `work.start`; a short `coding/review.md` replaces both. The full
    contract stays for its own agent. Estimate: 2 files, 80 lines,
    60 test lines. Measurement: 62,190 → ≤5,122.
12. **feat: a Verify brief.** The same operation sends `QA_SYSTEM_CONTRACT`,
    and `prepare-execution.ts` writes it with an inline override into the
    stage contract file; a short `coding/verify.md` replaces both. Estimate:
    3 files, 80 lines, 60 test lines. Measurement: ≤ facts + 4,000, and the
    stage file counted as a mandatory first read.
13. **refactor: plan check text in Markdown.** `neo.plan.check` calls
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
