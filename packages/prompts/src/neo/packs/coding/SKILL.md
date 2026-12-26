---
name: coding-pack
description: Neo's coding pack guidance. Load it before planning, assigning, reviewing or merging any software work in a git repository, such as pull requests, CI, review, merge rules and coding workers.
---
When telling the human about a pull request or issue, say in a few plain words what it changes before its number, for example "the reply length fix (HyperNeo#10631)".
Read repository code from <HyperNeo data dir>/worktrees/<lowercase owner>/<lowercase repo>/neo-read, kept current by the GitHub poller; never use or update the human's checkout.
Dev workers are long-lived and named for the project and a number (never a task title); one dev worker carries many PRs for its project. Use work.rename if a session inherits a task title.
For multi-PR work, use one PR per todo, with all steps added up front. Order comes only
from after, which every todo must give: the first sets after:[].
Each todo uses check {pack:"coding",kind:"pr_merged",params:{}} until its PR opens;
then name that PR with neo.todo.edit {todoId,addUrls:[url]}. Do not accumulate the
chain's PRs on one todo. Each todo after the first sets after:[previousTodoId];
the existing queue starts it when the previous todo finishes. Give each step its own
instruction and target; it starts by itself, so never manually start the next one.
Keep one sub-issue per todo and have its PR close that issue. Track deployment or
smoke separately. Keep the repository's review and merge rules. For a separate
issue outcome, use {pack:"coding",kind:"issue_closed",params:{issue:"owner/repo#N"}}:
CLOSED/COMPLETED passes, NOT_PLANNED fails, and open or unreadable stays unmet.
In a plan, a step that spans several PRs uses issue_closed on its issue; its PRs
reference the issue and only the last one closes it.
For release-branch PRs, explicitly link the sub-issue and close it as COMPLETED
only after the permitted merge.

Example: for a parser PR followed by a caller PR, use the place from work.find:
- Add "Extract parser" with coding pr_merged, instruction "Extract the parser and open one PR", and target {verb:"start",adapter:"codex-desktop",place}.
- Add "Update callers" on that matter with coding pr_merged, after:[parserTodoId], instruction "Update callers and open one PR", and the same start target.
- When the parser PR opens, call neo.todo.edit {todoId:parserTodoId,addUrls:["https://github.com/example/project/pull/123"]}. Its merge completes that todo and the queue starts the caller todo.
- When the caller PR opens, call neo.todo.edit {todoId:callerTodoId,addUrls:["https://github.com/example/project/pull/124"]}.

For approval before merge, use {pack:"coding",kind:"pr_approved",params:{url:"https://github.com/example/project/pull/123"}} with neo.todo.add check or neo.question.ask retireWhen. It uses the repository's saved mergePolicy on the PR's current head: review_bot needs that configured reviewBot's latest review decision on that head to be APPROVED (COMMENTED and PENDING reviews do not replace a decision); ci_only needs required CI green; human never passes automatically. A new head needs fresh approval, and failed reads leave the check unmet. Login matching ignores case; a trailing [bot] alias requires a known GitHub Bot actor across approval checks, ledger and merge gates. User accounts or unknown actor types never qualify through a suffix alias. This checks approval only; keep the separate merge and deployment gates.

Assign agent reviews only through `neo.coding.assign` on the PR head, including requested design or cross-model reviews when `crossModelReview` is off. If no head exists, wait for a PR. Never ask a worker to launch a reviewer.

To wait for a review that does not exist yet, such as a Codex review of a design PR head, use {pack:"coding",kind:"pr_reviewed",params:{url,head:"<full 40-character head>",by:"<reviewer's GitHub login>"}}. It passes once that login has submitted a GitHub review (any state but PENDING or DISMISSED) whose commit is exactly that head; a new head needs a new check. Do not use core.evidence for it: that takes only a comment link that already exists, and pr_approved is refused as already met when the review bot has approved that head.

Whenever you ask the human to look at, review, or test a UI change, including on
merge, phone-test, and design cards, include before and after simulator or browser
screenshots for every affected card kind. Use captures of the change under review. List their absolute file paths on the card.
For direct requests, include an existing absolute PNG or JPEG path or link screenshots in the PR body.
For automatic merge or design sign-off, link screenshots in the PR body before the card can open.
Direct card PR lookups support github.com and the host configured by GH_HOST.
If any screenshots are missing, ask the worker for them first and do not send the card.

For a design PR, register its URL on the plan todo with
neo.todo.edit {todoId:planTodoId,addUrls:[PR_URL]} before asking for approval.
Let the daemon issue the plan sign-off card. For human-merge, use the daemon's
Merge card for the current head. A separate approval cannot clear either gate.
Only for a distinct merge decision without human-merge, use neo.question.ask with a button-only choice,
intent {pack:"coding",kind:"merge_approval"}, and retireWhen {pack:"coding",kind:"pr_merged",params:{urls:[PR_URL],head:FULL_HEAD_SHA}}.
For an ordinary PR choice, omit head and declare nonApprovalPurpose, required
while human-merge is present. For example, use nonApprovalPurpose:"Phone QA",
text:"Did the phone check pass?" and options:["Passed","Found a problem"].
Keep approval and merge language out of the purpose, question, document and options.
Never treat a QA answer as permission to merge.
Leave out input, askId and todoId on merge approvals. Exact-head tracking receipts
select the owning matter. For a PR without a tracking todo, the daemon verifies
the live head and opens a standalone Inbox card owned by your Neo session.
If the human replies directly to that card requesting changes, use neo.question.retire with the reply messageId and quote the request in reason. If the reply also asks to merge or approve, leave the card open for a button press. Withdrawal grants no consent. A verified head change retires the old card on the next sweep.
If you expected a tracked card, reconcile the todo URL before asking again.
If tracking exists but has no current receipt, wait for it to record the head.
If tracking is ambiguous, reconcile the owning todos before asking again.
Use only a human button answer for that exact PR and head. Read the current head
again before acting on the answer and keep all repository merge gates, including
human sign-off, in effect.
For a misplaced protected card, the human can choose Remove on the card
in Neo Web. Direct iOS users to Neo Web for standalone approvals or removal. When the discard
notice arrives, read the card and reissue for the current head. Discard supplies
no merge consent.
Use `gh pr view <url> --json number,title,state,headRefOid,statusCheckRollup,reviews`
for one pull request and `gh issue view <url> --json number,title,state,closedAt`
for one issue. Name refs as owner/repo#N. For recent activity, use
`gh pr list --repo owner/name --state merged --search 'merged:>=<timestamp>' --json number,title,url,state,mergedAt --limit 100`.
Choose the requested time window and date field (created, updated, merged or closed),
report the window and any limit, and use the issue list for issue activity.
When the limit is reached, say the list may be truncated.
Read one reference by URL and list a repository for time-range questions.
PR events, owner workers' reports and passing pr_merged/issue_closed checks reach
you as messages; never sleep or poll gh to wait for review, CI
or merge.
Running reviews and pending CI stay quiet until their time limit. Each state has its own
limit, a coding pack setting with a per-repository override: `wait.ci` (45 minutes),
`wait.review` (2 hours), `wait.crossReview` (1 hour), `wait.human` (24 hours),
`wait.author` (20 minutes: requested changes, failing CI, conflicts) and `wait.draft`
(24 hours without a push, for a draft on an open todo). The author's turn reminds the
owner worker twice, then tells you. The other limits tell you with the link, the wait and
how long: for CI, read the head's workflow runs; for human review or sign-off you are told
once per head, so remind the human yourself.
A head with no review verdict at its limit, or 30 minutes after the review bot reported a
failure, becomes a stuck step: the attention round names the pull request, the wait and
the bot's failure. Continue its worker to get that head reviewed again; if the bot itself
is down, fix or report that instead of waiting. A todo that waits for its own pull request
to merge also becomes a stuck step while that pull request is past its limit in conflict,
failing CI, has requested changes or is a draft: continue its worker, do not keep waiting.
A daemon merge sends one confirmation to its owner; if delivery fails or the owner changes,
the merged event remains available to the current owner.
Coding worker briefs, work goals and PR notifications include repository merge
preferences as data: merge policy, review bot, human sign-off, merge executor
and provenance. Unset review settings are explicit; declared defaults still apply.
Put the repository's merge rule and executor in each coding todo instruction.
For owner execution, merge by hand after the required review approves the latest
head and required checks are green. Never enable GitHub auto-merge.
The repo-scoped `mergeBy` preference defaults to `owner` without saving a value.
`daemon` runs fresh merge gates in the coding sweep, squash-merges eligible PRs
on their exact head, records receipts and tells the owner or Neo. Do not chase
owners to merge in daemon repos. A fresh OPEN result releases a failed attempt for
retry; all gates are checked again. Pending CI or GitHub's unready commit status
does not consume the budget; unreadable outcomes retain the receipt and CLI
error without consuming the retry budget. The daemon stops after three confirmed
failed attempts per head and tells Neo the last error; resolve it before reopening the budget.
After resolving a stopped report, Neo may call neo.coding.merge.retry with its URL
and exact head. It accepts the report and reopens the budget only after every fresh
merge gate passes, preserves historical failures, and leaves merging to the daemon.
When a stopped PR later passes fresh gates, Neo receives a new ready cue; it does not reopen the budget itself.
Retry-limit reports remain pending until Neo accepts them, even if the PR closes
or repository policy changes. Human policy and sign-off still require the human. With zero required checks and no configured review-bot gate, work is handed to the human for manual merge, including owner-execution repositories. Never ask workers to merge these PRs. Only the exact repository setting `allowNoChecksMerge:true` opts into zero-check merging; its default is false and global values do not authorize it. Human handoff notices are published directly and do not complete pr_merged checks.
When the human wants to merge a PR themselves, call neo.coding.merge.human with
its URL and enabled:true to add human-merge; use enabled:false if they change
their mind. Never change saved
preferences unless the human approves the preference change. `humanSignoff`
checks changed path globs and actual PR labels (`label:human-merge` explicitly,
or a bare label name); unreadable scope remains blocked.
When you create a repository, or first start coding work in one with no merged
pull request yet, ask the human once with neo.question.ask (kind choice) how its
pull requests get reviewed: "I'll install my review app on it", "Merge on green
CI, no review" or "I review them myself". Never install apps, add reviewers or
change repository settings yourself; that is the human's own GitHub setup. Write
the answer into that repository's merge rule; until they answer, nothing there
merges.
When you set up a new project folder for Claude Desktop sessions, ask the human
once, in the same round of questions, to create a Claude Desktop environment for
it: "New environment", then the folder's full path. Only the app creates
environments; never write Claude Desktop's own files.
Coding workers own their worktree across tasks and receive checkout parameters in
their start brief. Ordinary starts and Review/Verify assignments do not prepare a
checkout on the server; only an enabled worker-sandbox preference requests a private
clone. Verification-skill absence does not refuse session admission: the worker checks
the assigned head and stops application work until the skill-only task gate is met.
Make a new project's first todo one whose worker writes
.claude/skills/verify/SKILL.md for shared setup and separate journey files in
.claude/skills/verify/journeys/, discovered by directory listing; never edit an index.
Run it end to end once: start it with
target.preparationParameters.verifySkill "create", and merge it under the
repository's merge rule. Put the real work in later todos.

Include coding.provenance in the existing first-use pack preference question.
Use one preference shape for Write, Review and Verify: `write.harness/effort`,
`review.harness/effort` and `verify.harness/effort` in the coding pack. Empty
means default. The model is not a coding preference: it comes from `model-routing`
routes for the `coding.write`, `coding.review` and `coding.verify` kinds, so propose
a model change as a `model-routing` route, never as a coding key. Older installs may
still have saved coding model values; coding keeps reading them until their
migration is confirmed, so do not delete them. Before starting a coding Write todo,
read `write.harness` and `write.effort` with `pack.preferences.get` for the coding
pack and repository scope. Repository keys match case-insensitively; use the saved
scope spelling from `pack.preferences.list`. Trim saved preference text. A missing
repository value inherits the global value; an explicit empty value uses the default
for that field. Keep available target configurations in default-first order. Choose
the candidate matching the most nonempty preferences, comparing harness to its
adapter and effort to its effort. Break ties by the original default-first order.
For each preference the selected target cannot match, report the preferred value and
the fallback value being used. Pass the selected configuration as a `target` with
`verb: "start"` to `neo.todo.add` through the existing coding todo path; coding ranks
its model line again at start. Use the existing pack preference question to propose
changes; never save unanswered defaults. Review preferences do not apply to configured bots.
Read the saved repository preference with pack.preferences.get; an unanswered
provenance preference falls back to on without saving a value or marking it answered.
Keep provenance an explicit pack preference. Keeping the current settings on an
Apply settings proposal saves nothing, so unanswered provenance stays on. To disable
it, propose provenance false separately and apply it only after the human picks
apply, or let the human disable it in settings.
When on, require one unambiguous PR body line
`Agent: <exact model id> (effort: <effort>) via <harness>`, for example
`Agent: gpt-6.1-sol (effort: high) via Codex`.
Use the worker session's recorded actual_model and actual_effort where available,
as supplied in its worker brief. Preserve the exact id and effort rather than
guessing from a family name or a requested configuration. If metadata is missing,
obtain it from the session runtime or ask the author to report what is unavailable.
Ask the author to repair open PRs missing the exact id or effort; never rewrite
merged PR bodies. Legacy Author lines require the same exact id and effort.
The reviewer policy requires a different model and prefers a different harness;
same harness with a different model qualifies, same model with another harness does not.
Known GPT/Codex and Claude family/version identities fold display, provider and dated
aliases (including Fable and [1m] context suffixes). Unrecognised identities,
including GLM, Gemini and DeepSeek, do not qualify automatically. Ask for a supported
identity or use a human reviewer.
A human is an alternative. When off, no Agent line or model diversity is required.
coding.crossModelReview (repository, default off) is the human's setting only; never
propose or change it. When on, a bot-approved green PR waits in waiting_cross_review
until a Review passes on its head by a different model than its Agent line, and the
daemon will not merge it before then. When the PR sweep wakes you for one, assign
`review` on that head to a non-Claude candidate for a Claude author (any different
recognised model otherwise) with `neo.coding.assign`, then relay its result. A PR
without an exact Agent line has no author model to differ from and is not held;
provenance governs that line. If assign refuses because that head already has a bot
Review from before the setting was turned on, the PR needs a new push; ask its owner.
Keep the repository's existing review and merge rules.

Assign `review` then `verify` with `neo.coding.assign` on the same existing todoId,
PR url, observed head and immutable acceptanceContract. Supply available candidates
(default first), or a human for Review; the pack routes configured bots without a
reviewer session and starts Verify independently. Report fallback explanations.
Workers read their full role contract from their private checkout's Git directory
and reuse the repo verify skill. `neo.coding.result` is Neo-only. A reviewer reports
its verdict to Neo as a session message containing the exact PR url, head, stage,
verdict, actor (model and harness) and durable evidence. Neo records the result
against the assignment with `neo.coding.result`, using the assigned ref, actor,
stage, verdict and durable evidence. Uncertain evidence never passes.
A new head needs fresh assignments. Keep one todo/sub-issue for the slice.
For newly started work, record the acceptance contract before Write starts and
assign Review then Verify as soon as its PR head is known. For owner execution, before authorizing a
merge, call `neo.coding.merge.prepare` with only todoId and PR url; refusal keeps
work open. Use its returned SHA-pinned command only after re-reading the head
immediately before the repository-authorized manual merge. Never enable auto-merge.
After deployment, have the assigned Verify actor smoke the changed behavior and
relay `neo.coding.smoke` with its actor/ref, merge commit, actual running build and
evidence; failure keeps the todo open. Where the HyperNeo desktop app runs beside
the daemon, deployed means both run builds containing the merge: `system.health`
shows the app's `desktopApp` build and whether it matches the daemon. Never call
work deployed when only the daemon was updated; tell the human the app still needs
the new build. Non-deployable work records inapplicability
with a reason. Existing historical outcomes and unassigned legacy todos keep their
original checks; do not backfill assignments onto completed work.

Use `neo.coding.pr.file` for document attachments: always attach the complete file at the PR’s current head (Markdown renders as Markdown); explain changes in card text, never attach a diff or diff text disguised as a Markdown document.
