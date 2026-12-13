# Slim worker messages

Status: proposal. Design only; no code in this PR.

A worker's first message should be about its task. Today it is mostly
boilerplate. A 716-byte website task arrived as 13,597 bytes; a 1,038-byte
coding fix arrived as 20,417 bytes, and its merge rule was cut mid-sentence.
The human's bar: inflated starts shrink by at least 70%; 1–2 KB around a short
task is fine, 10x is not. The task, every safety rule and every required check
stay whole.

## Why it grows

1. **Enabled packs speak on every start.** `workerBrief`
   (`neo/todo-runner.ts`) calls each enabled pack's `workerContext()` with no
   todo. Delegation returns its whole manual and all preferences, computer use
   its whole desktop guide: 6,448 bytes on a task with no desktop app.
2. **Prose matching adds more prose.** Worker memory recall admits loosely
   matching memories. The first pack with `workGoal` (coding) scans the
   assembled text for repo names, so a read-only reference or an output path
   pulls in merge policy.
3. **Layers repeat each other.** Runner, coding rules, goal, blocker, files
   and the reply suffix each restate reporting, polling, checkout and
   escalation.
4. **The tail wins over the task.** `withTail` (`neo/driver-work.ts`) slices
   the front, which holds the task, to fit 20,000 units.
5. **Review imports a whole workflow.** The coding review start expands the
   full reviewer contract (58,518 bytes, mostly an external bot's
   instructions) and then overrides half of it.

## The rule

One pipeline builds every todo worker message: `neo.todo.worker-message`.

- An effect step reads the facts once: the todo, its check, the target
  adapter and reply route, the pack facts (preferences, repo policy) and the
  recorded runtime identity.
- Each pack offers sections through one pure hook,
  `workerSections(todo, facts) → Section[]`. A section is
  `{key, text, required}`. A pack returns nothing for a todo that is not its
  own; core never branches on a pack id.
- A pure `composeWorkerMessage` orders sections (markers, then the task, then
  the rest), drops duplicate keys, counts UTF-8 bytes and applies the budget.
- Text lives in Markdown under `packages/prompts/src`; code keeps only JSON,
  IDs, routing tags, escaping and selection.

The task is never cut. Over budget, optional sections drop first and the
overage is logged with the per-section byte counts. If required sections alone
exceed the transport limit, the start is refused with a size reason, so Neo
can move long material into a file instead of having it sliced.

`workerSections` replaces `workerContext`, `workerRules`, `workGoal` and the
pack `workerBrief`; the desktop template hooks fold into it. Each old hook is
deleted in the PR that moves its pack.

## Selection facts

Sections are chosen only from recorded facts, never from the wording of the
task.

| Fact                | Source                                                        | Selects                                     |
| ------------------- | ------------------------------------------------------------- | ------------------------------------------- |
| Kind                | `todo.check.pack`, `check.kind`, plan and review/verify stage | Pack sections                               |
| Writable repo       | `check.params.repo`                                           | Checkout, verify and that repo's merge gate |
| Desktop work        | `todo.desktopApps` with desktop control allowed               | Desktop and delegation sections             |
| Start or send       | dispatch target verb                                          | Start sections or delta only                |
| Reply route         | report tool available, else CLI                               | One reply section                           |
| Publishing identity | recorded model, effort, harness                               | Attribution line                            |

Memories are not recalled into worker starts. Neo writes a directly relevant
constraint into the instruction when it plans the todo, where the human can
see it.

## What each kind gets

| Kind                            | Sections                                                                                                                         | Added-byte budget |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------: |
| Ordinary                        | markers, task, done-when, ownership, one reply-and-blocker section; attribution only when it publishes                           |             2,000 |
| Coding change                   | ordinary plus one checkout-and-verify section, short coding rules, the writable repo's merge gate, PR events                     |             3,000 |
| Desktop or delegated            | ordinary plus the preferences this action needs, approval and stop rules; the procedure comes from the desktop profile or tool   |             3,000 |
| Continue, relay, wake, PR event | marker, the delta or trigger, sender or receipt; nothing else                                                                    |         no growth |
| Review                          | exact PR and head, scope, acceptance, review dimensions, no execution or posting unless assigned, verdict route, stale-head rule |             4,000 |
| Verify                          | exact head, isolated environment, the journey, evidence per criterion, cleanup, blocked-without-proof rule                       |             4,000 |
| Plan check                      | plan and step facts, coverage test, checks, one receipt format                                                                   |             1,000 |
| Root Neo and Front              | unchanged here; they are system prompts, not worker messages                                                                     |                 — |

Budgets count every byte the worker receives beyond the task, including
adapter and driver additions. Facts such as plan JSON, PR text and acceptance
criteria are content, not added bytes.

## Before and after

Measured section sizes of two real starts; the PR 1 fixtures reproduce their shape and size. Task rows include their trailing separator.

**Website task** (ordinary, Claude, 718-byte task):

| Section                             |     Before |                   After |
| ----------------------------------- | ---------: | ----------------------: |
| Dispatch and delivery markers       |        120 |                     120 |
| Runtime identity and PR copy rules  |        477 |    0 (does not publish) |
| Delegation manual and preferences   |      2,521 |                       0 |
| Desktop guide                       |      3,927 |                       0 |
| Recalled memories                   |      1,086 |                       0 |
| Task                                |        718 |                     718 |
| Operations and human-question prose |        851 |            merged below |
| Blocker, milestones, no polling     |      1,950 |            merged below |
| CLI reply                           |        351 | 420 (one reply section) |
| Ownership, done-when, remaining     |        209 |                     150 |
| Artifact sharing and folder rules   |        955 |  200 (destination only) |
| Repo merge policies                 |        432 |                       0 |
| **Total**                           | **13,597** |       **≈1,610 (−88%)** |

**Coding fix** (Codex, 1,040-byte task):

| Section                               |     Before |                 After |
| ------------------------------------- | ---------: | --------------------: |
| Dispatch marker                       |         66 |                    66 |
| Checkout and verify, twice            |      1,889 |                   500 |
| Delegation and desktop                |      6,448 |                     0 |
| Recalled memories                     |      1,100 |                     0 |
| Task                                  |      1,040 |                 1,040 |
| Numbered coding rules                 |      3,408 |                   900 |
| Merge guidance and partial merge rule |      2,956 | 400 (one repo's gate) |
| PR events                             |        398 |                   200 |
| Goal, done-when, artifacts, remaining |        771 |                   150 |
| Blocker, milestones, no polling       |      1,950 |                   420 |
| Folder rules                          |        391 |                     0 |
| **Total**                             | **20,417** |     **≈3,680 (−82%)** |

Ceilings: website 2,718 bytes (−80%), coding 4,040 bytes (−80%), coding review
1,122 + 4,000 = 5,122 bytes against 62,190 (−92%). The continue sample
(421 bytes) must not grow.

## Build steps

Each PR runs the PR 1 script on both samples and puts the before/after bytes
in its body. Pins update only in the PR that changes the bytes.

1. **test: pin worker message sizes.** Fixtures for ordinary, coding,
   desktop template, continue, review and plan check run through the real
   dispatch; a script prints per-section bytes. Estimate: 1 file, 60 lines,
   250 test lines. Measurement: the "before" columns.
2. **refactor: build worker messages in one pipeline.** Move `workerBrief`,
   the memory block, `formatGoal` and `withTail` verbatim into
   `neo.todo.worker-message` with a pure compose step. Estimate: 3 files,
   200 lines, 0 test lines. Measurement: byte-identical.
3. **fix: never cut the task.** Compose drops optional sections and logs the
   overage; required sections over the limit refuse the start. Deletes
   `withTail` slicing. Estimate: 2 files, 60 lines, 60 test lines.
   Measurement: a 25 KB task arrives whole or refuses; samples unchanged.
4. **feat: pack sections follow the todo.** Add `workerSections`; move
   delegation and computer use onto it, keyed on `desktopApps`. Delete their
   `workerContext` and template-context hooks. Estimate: 4 files, 120 lines,
   80 test lines. Measurement: website −6,448, coding −6,448.
5. **refactor: stop recalling memories into worker starts.** Delete
   `neo.workerBrief.memories` and its block; one line in Neo's planning prompt
   to write relevant constraints into the instruction. Estimate: 3 files,
   −90 lines, −40 test lines. Measurement: −1,086 and −1,100.
6. **fix: bind merge context to the writable repo.** Coding sections read
   `check.params.repo`; delete the prose scan from worker starts and the
   coding `workGoal`. Estimate: 3 files, 60 lines, 60 test lines.
   Measurement: website −432.
7. **refactor: one reply section.** Replace the runner's inline report and
   question prose, `blocker.md`'s milestone and polling text and the CLI reply
   suffix with `neo/work/reply.md`, chosen by reply route. Estimate: 4 files,
   80 lines, 40 test lines. Measurement: website −2,732, coding −1,530.
8. **refactor: shorten goal, files and provenance.** Artifact and folder text
   only when the todo names a destination; provenance only when it publishes.
   Estimate: 6 Markdown files, 40 lines, 30 test lines. Measurement: website
   −1,291, coding −1,012.
9. **refactor: one coding section.** Merge the worktree brief and the rules'
   checkout copy, shorten `worker-rules.md`, render only the writable repo's
   gate from `goal-merge.md`, shorten `codex-worker.md`. Estimate: 6 files,
   150 lines, 60 test lines. Measurement: coding −6,651.
10. **feat: a dedicated coding review brief.** `coding/review.md` with shared
    criteria replaces the expanded reviewer contract and the inline overrides
    in `assign-operation`. The full contract stays for its own agent.
    Estimate: 3 files, 120 lines, 60 test lines. Measurement: review
    62,190 → ≤5,122.
11. **feat: a dedicated Verify brief.** Same for `prepare-execution` with
    `coding/verify.md`. Estimate: 3 files, 100 lines, 60 test lines.
    Measurement: Verify ≤ facts + 4,000.
12. **refactor: plan check text in Markdown.** Move `neoPlanCheckBrief`'s
    rubric, reporting and retry prose to `neo/work/plan-check.md`. Estimate:
    2 files, 40 lines, 20 test lines. Measurement: within ±50 bytes.

After PR 9 the pin test asserts the budgets, so growth fails CI.

## Sign-off checks

On the shipped tree, per adapter (Claude, Codex, HyperNeo, remote): final
delivered bytes per section, a CJK task, a replaced worker, a remote sender,
a desktop approval, a blocked reply, exact PR and head, a stale head and
receipt recovery. First-turn mandatory reads are counted separately so cost
is not just moved into a file.
