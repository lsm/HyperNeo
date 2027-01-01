import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { NEO_TOOL_DESCRIPTIONS, neoToolDescription } from '@hyperneo/prompts';
import type { MessageHub } from '@hyperneo/shared';
import type { SessionManager } from '../../../../src/lib/session/session-manager.ts';
import { InternalEventBus } from '../../../../src/lib/internal-event-bus.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';
import { describeOperationDefinition } from '../../../../src/lib/operations/discovery.ts';
import {
  NEO_RESIDENT_FAMILIES,
  residentToolDescription,
} from '../../../../src/lib/operations/resident-tools.ts';
import { createNeoService, createNeoOperations } from '../../helpers/neo-service.ts';
import { createTestDb } from '../../../helpers/database.ts';
const moved = [
  {
    file: 'preference-operations.ts',
    name: 'pack.preferences.set',
    text: 'Set a declared pack setting. Only the local human may write; agents cannot change settings.',
  },
  {
    file: 'preference-operations.ts',
    name: 'pack.preferences.get',
    text: 'Read a setting at exact scope, then pack global. Missing is unanswered.',
  },
  {
    file: 'preference-operations.ts',
    name: 'pack.preferences.list',
    text: 'List saved pack settings with scope and human provenance. Missing defaults are never applied.',
  },
  {
    file: 'preference-questions.ts',
    name: 'pack.preferences.ask',
    text: 'Ask the human to apply typed pack settings. The daemon displays and binds this exact immutable proposal as a choice to apply these settings or keep the current ones; no settings change until the human picks apply. For a stalled plan check, pass its todoId and, if there is an open question about that check, its id as replaces. Applying settings retries the check once. Otherwise omit todoId for a standalone Inbox card. To offer a pick among values, pass alternatives (2–5 value sets) instead of values: each becomes one option before keep, and only the option the human picks is applied. Reuse requestId for pending retries; question_closed means use a new requestId to ask again. For model-routing, read the global rules with pack.preferences.get first. Propose the complete updated list under key rules, preserving existing entries. Use a separate {line:{provider,model},allow?,minEffort?,maxEffort?} per model. With any allow:true for a provider, only its allow:true models qualify. An allow:false always excludes that model. Omit allow to change only the effort range. To limit a model to some kinds of work, give its own entry only:{kinds:[...]} to allow just those kinds, or never:{kinds:[...]} to exclude them; this entry takes no allow or effort fields. The kinds are general, investigate, operate, design, coding.write, coding.review and coding.verify; research is investigate. Use off, low, medium, high, xhigh, max or ultra in increasing order. For automatic thinking effort, propose model-routing key effort as {default,raise,never}: default is the starting level, raise says whether clearly hard or high-stakes work may go above it, and never lists levels automatic routing must not pick (default cannot be one of them). Unset means {default:"medium",raise:true,never:[]}. Explicit efforts the human names and saved route efforts still apply.',
  },
  {
    file: 'preference-questions.ts',
    name: 'pack.preferences.applyAnswer',
    text: "Retry applying a bound settings question by questionId only. Requires the human's recorded apply answer; accepts no replacement values. Already-applied answers never overwrite later human changes.",
  },
  {
    file: 'question-operations.ts',
    name: 'neo.question.ask',
    text: "Ask one necessary question about a human message or an open matter you own. Pass input from the human message. An ordinary question on an unbound input opens a standalone card. In the human's language, give a short Markdown title and the decision, why it needs them and what the choices do. Use a few bullets or a small table and bold the key choice. text is at most 400 characters without internal IDs; put longer supporting material in document. Ask only for what you cannot determine yourself, never for bookkeeping. Give every card tappable options. For a genuinely open-ended question, use neo.publication.publish to send a plain message. If the draft needs a matter, a new matter requires sourcePlan (a plan link or null) and goal (a string done-when in the human’s words: a goal, listed in the Goals view with that line and kept open after its steps finish until met; or false: an ordinary matter). Leave both out for a standalone question or an existing matter. If a chat answer is refused as card_reply, use the original input named in the refusal to add work.\n\n- For one worker's output, set sourceSession {adapter,id,daemon?}; omit for mixed or absent sources. It adds an Open session link without changing the answer controls. focused:true needs a readable sourceSession and preserves the matter's link after the card retires. Its discussion relays are status only. artifacts retains up to 16 saved attachments, fixed-head Git references or verified local Markdown/HTML handoff publicReference values.\n- For a question about one todo, pass its todoId. Otherwise supply retireWhen {pack,kind,params}. It defaults to the linked todo's check; supply it explicitly for a missing check or invalid, foreign, done or removed todo. With an explicit check, an unusable todo produces an unlinked card and todo_closed. Choose an installed pack check that proves the question is unnecessary. Fix returned check warnings before waiting. Sweeps retire the card on a pass, record evidence, release holds and notify Neo. Unmet or unreadable facts leave it open. Unsupported or malformed checks are refused. A linked todo's removal or disappearance also retires it; an open linked card blocks manual todo completion.\n- When a verdict file makes the question unnecessary, use core.evidence {path, requiredLine, modifiedAfter}. Have the worker replace the report each run and write the exact success line as the final nonblank line only on success. Set modifiedAfter to the current run's start as an ISO timestamp. Use this explicitly if the linked todo's check only proves that the file exists.\n- replyTo cites human input without marking it answered. Unknown, foreign, queued and non-human IDs are omitted. Success on a consumed input writes one linked chat notice; do not publish a second. Options remain on the card.\n- choice: 1–6 action options; one option confirms, multiple enables pick-any. Use self-contained action text such as “Keep the note” or “Close it”; omit todo operations. Use one short details line keyed by exact option text, and the exact recommended option in recommended. Never refer to options by number, letter or nickname in text. Free text the human replies in chat reaches you; omit catch-all and defer options. Use buttonOnly:true when an ordinary choice requires an explicit button answer.\n- archive: to archive local sessions you did not start (not_started_by_us), ask one card with archive:{refs} (1–50 local work.find refs), one option such as “Archive them”, no multiple or confirm, and each session's title on its own line, once per session, in text or in document for a long list. Only the human's button press archives them; a chat reply does not. Refs on another daemon are refused.\n- relay: relay a worker question you cannot answer in your own words, one line of at most 80 characters, with 2–6 options. Its answer goes to the worker. For a native app prompt, pass its options or an empty array for free text or approval. The card opens the app where the human answers. Use todoId, or session (its notice key) if there is no todo; the daemon follows that session in a matter.\n- Relay checks that a staged live Codex prompt still waits in the same turn. An open card for that turn is returned unchanged. A new wait in the same untracked Codex turn can produce another session notice. Relay it using that notice's session key. Retry worker_status_unavailable after the worker status can be confirmed. For no_worker_question, refresh work.status before acting. Other relays require no other open card.\n- For a desktop action relay, pass its todoId, text \"Review desktop action\", and options []. The daemon uses the requested action for the card text and buttons. The human's button records a decision only. Leave execution to the human.\n\nFor other kinds use replaces to replace an open card on the same matter or on the same standalone input atomically. A closed same-matter replaces ID is ignored. Unknown or other-matter IDs are refused. Without replacement, an open card blocks a new one. A proposal, relayed-session work decision or card the human held cannot be replaced; wait for the human (who can also take back a held card).",
  },
  {
    file: 'question-operations.ts',
    name: 'neo.question.retire',
    text: 'Retire an open question you own when it no longer needs an answer, with the reason in one short sentence. If the human made the card unnecessary in chat, pass messageId (the id of their `<human-message>` received this turn, about this card or its matter) and quote their words in the reason; a bad citation is refused. Retiring the last card a step waits on releases that wait. The retired question leaves the open questions and shows in Details as no longer needed. For your standalone merge approval, only withdraw on a direct reply requesting changes. Cite that messageId and quote the request. Withdrawal grants no approval. A proposal or relayed-session work decision must be answered by the human and cannot be retired. A card whose unfinished todo has no instruction and no check is refused until that todo is settled. A card the human holds (heldAt) is refused too: they put it aside on purpose, so do not remind them about it. An already closed question comes back unchanged.',
  },
  {
    file: 'question-operations.ts',
    name: 'neo.question.get',
    text: "Read one of Neo's questions to the human by id: its text, state and answer. Its document field, when present, returns the full text separately from the short card text. answeredByHuman is true only when the human answered it, by button or in their own chat; use it to check a decision another session reports. resolvedByAgent marks a cited Neo resolution, whose durable citation is in retiredReason; it is never human approval.",
  },
  {
    file: 'question-operations.ts',
    name: 'neo.question.answer',
    text: "The human's answer to an open question: no or yes, the chosen options, their words, or the todos to start. The answer goes to the matter's Neo session. Through the local session door, an allowed relay sender passes the human's exact words as answer, with where and when they said them.",
  },
  {
    file: 'rule-questions.ts',
    name: 'neo.rule.ask',
    text: 'Default path for standing-rule edits in any Neo turn: ask the human to apply or keep the exact add/remove arrays. Removal uses exact saved text. No rule changes until the human picks apply. The daemon opens a standalone card in the Inbox; omit askId, which is ignored. Pending retries reuse requestId; question_closed needs a new requestId.',
  },
  {
    file: 'rule-questions.ts',
    name: 'neo.rule.applyAnswer',
    text: "Apply only the immutable rule edit bound to questionId after the human's recorded apply answer, in any turn. Accepts no replacement values. Check this result after that answer: changed current rules can prevent application; a refusal leaves them unchanged. Repeated application never overwrites later changes.",
  },
  {
    file: 'todo-operations.ts',
    name: 'neo.todo.add',
    text: "Add a titled todo.\n\n- Matter: for a human's direct request that the root does not send to neo.matter.propose, pass input; the daemon opens or finds its matter and the todo starts without a card. When this opens a new matter, pass topic (up to 12 display cells) and sourcePlan: a link to the plan it carries out, or null; leave sourcePlan out when the matter exists. With no input, pass askId only for the first steps of a matter the human agreed to; for a follow-up fix or next slice, name in after the step it fixes or continues and leave askId out. It joins that step's matter, including an older matter that still needs implementation. Otherwise a step finished more than a day ago opens a new matter without a card; the human sees the new matter as its own card, titled by the todo. Refusals: not_in_matter (name the step it continues, or omit askId), proposal_required or not_authorized (use neo.matter.propose), after_spans_matters or after_spans_projects (name steps of one), follow_up_settled (propose the next work), placement_changed (read the matter and add it again).\n- Goal: every call that opens a new matter must pass goal; leave it out when the matter exists. A string is the done-when in the human's words: the matter is a goal, listed in the Goals view with that line and kept open after its steps finish until the standard is met. false makes an ordinary matter.\n- Order: after is required: [] for parallel work, or the exact prerequisite IDs. A runnable todo starts by itself once its prerequisites pass and a slot is free; never start todos yourself. For multi-PR work use one PR per todo with a merge check, chain them with after, and pin each opened PR with neo.todo.edit addUrls.\n- check {pack,kind,params}: the daemon writes doneWhen. Use an installed pack's check, such as core.human_confirmed {questionId}, core.evidence {url: link}, or core.evidence {path: absolute path} for a todo without a repository. Repository todos use pr_merged, pr_approved, pr_reviewed {url,head: full commit,by: reviewer's GitHub login} for a GitHub review by that login on an exact head (for example a cross-model review), issue_closed, deployed {repo,sha: full commit}, or core.evidence {url} for an existing comment link. A merge check without instruction or a bound worker needs params.urls. A PR already tracked by another live merge todo in the same matter is refused. Name the outcome this step's work produces: a check that already passes is refused.\n- For a todo without a repository, use core.evidence {path, requiredLine, modifiedAfter} to check a verdict file. Have the worker replace the report each run and write the exact success line as the final nonblank line only on success. Set modifiedAfter to the current run's start as an ISO timestamp. Reserve {path} alone for deliverables whose existence proves completion.\n- instruction is required, even for a check-only step or a bind. A step with an instruction and no target is yours: once ready it is your turn, even while its check is unmet; do it or give it a target. A step that waits on reviewers or CI still has a doer, told to watch the review, fix findings and see it merged.\n- Set named.workKind to general, investigate, operate, design, or a kind from an enabled pack. Use investigate for uncertain research. When known, give estimate {files, lines, testLines, by} for design or coding.write, and {steps, by} for general, investigate, operate or coding.verify. Omit the estimate for coding.review. Use by:\"design\" when copying the estimate from a design and by:\"neo\" for your own estimate. The estimate is fixed at creation.\n- For a new worker use target {verb:start,adapter,place?}. With model routing enabled, omit provider, model and effort by default. The daemon ranks eligible lines for that adapter using saved routes, rules, usage and reset times. An adapter-only start compares this machine and all attached daemons. Explicit places and repository work keep their placement. For a Git repository on a paired daemon, copy the full place from work.find into target.place, including daemon and codeIdentity. Saved model-routing rules restrict models by provider and clamp automatic effort to supported levels within each model’s range. It fills missing fields and records the first choice and reason in named.routing. Unknown usage stays unknown. Keep any provider, model or effort the human chose. For a deliberate override, name the required fields. For a manual comparison, invoke neo.model.rank with a line for each daemon and pass its rankingId with the complete choice.\n- With routing disabled, or for {verb:send,ref,model,effort,provider?}, name model and effort, and provider unless the adapter fixes it. HyperNeo needs a provider and accepts off, low, medium, high, xhigh, max or ultra. Use {verb:bind,ref} for work already underway with satisfied prerequisites (after: [] if parallel). This records doing and sends the instruction to that session. A send also needs the worker to run exactly those settings; when refused identity_required, start a fresh worker. The instruction text never selects them. For a send that may need a prepared replacement, include this todo's preparationParameters and sandbox. After dispatch, check neo.todo.read before reporting that the requested worker started. For Copilot (copilot-cli), set copilotClient to desktop or cli only when the human requires that client.\n- Workers are long-lived sessions named for the project and a number, never for a task. New local workers default to '<engine> <project> <n>'; set target.name only for another name that follows this rule. named records the engine, session, repository or folder the human named; for a named session use an exact work.find {session} ref.\n- desktopApps lists the bundle ids of the apps on this computer the step drives; each must be on the matter's approved proposal card with the visibility disclosure, or the human message in input must directly ask for the work (name the exact app for a category such as \"browser\"); that message approves the apps for this todo only. For a browser step the human did not name a browser for, list the chosen browser plus Safari (com.apple.Safari), or Chrome if Safari is the chosen one, so the worker can switch if one breaks. For any other work, propose it with desktopApps. Use a local HyperNeo start target or none, and leave provider, model, effort and named.desktopControl out.\n- plan is required: true for a todo that writes a design or a work plan, otherwise false. List the plan's ID in after for each dependent lane. For a plan with one design PR, the daemon drafts missing implementation steps, checks the plan, and posts its sign-off card before merge. Other plans use work.start role:check and then neo.question.ask signoff:true with the current step IDs. A finished plan needs a dependent implementation todo before its matter can settle done.\n- priority follows the human's urgency: urgent, high, normal (default), low. When an investigation or design is expected to produce a change, add the implementation todo with after:[its id] as soon as the change is known. Use named.workKind coding.write for a code change or operate for an operational change. Further investigation does not fulfill this dependency. Set producesFollowUp:true for other work such as inventory that yields follow-up todos.",
  },
  {
    file: 'todo-operations.ts',
    name: 'neo.todo.edit',
    text: 'Edit a todo on an open ask you own: title, priority, after (for example to drop a prerequisite that was removed), or check {pack,kind,params}, which regenerates the completion sentence; set doneWhen alone to reword that sentence. deliveryScope implementation includes the build steps in sign-off. Both scopes require a build before the matter settles done. Keep one PR per todo: addUrls pins only this todo\'s PR to its existing merge check; unsupported URLs are recorded without changing it.\n\nRecord evidence with done met for facts you read, or reported for a claim you cannot read; the todo finishes when its check passes. artifacts keeps saved attachments and fixed-head Git references.\n\nBefore a todo starts, set or replace its start target with {todoId,target:{verb:"start",adapter,provider,model,effort}}. Pass rankingId from neo.model.rank. This works repeatedly on queued plan steps. An existing start keeps its place and checkout settings. Leave instruction and after out to preserve the signed step and its order. For a doing todo use neo.todo.retarget.\n\nAn unstarted todo\'s instruction can change but cannot be cleared. Include it when missing, assigning a send target or restoring a removed todo whose worker never started. Keep a signed instruction unchanged. Targets follow neo.todo.add and a new coding start needs a work.find place. When a todo with no instruction is your turn (work_missing), give it one or remove it. An unanswered card refuses the edit. Use neo.todo.wait to wait for a condition, a time or a card, and neo.question.ask to ask the human.',
  },
  {
    file: 'todo-operations.ts',
    name: 'neo.todo.hold',
    text: "A hold means the human set a todo aside: it stays put with no timer until the human releases it. Only the human pauses or resumes a step. When the human asks you in chat to pause or resume one, pass humanMessage, the id of that message; never pause or resume a step on your own. Pass reason null to release a hold; the daemon sends the worker of a started todo on by itself. Use neo.todo.continue only when the receipt records resume_not_sent. When a step waits for a condition, a time, another todo or the human's answer to a card, use neo.todo.wait instead.",
  },
  {
    file: 'todo-operations.ts',
    name: 'neo.todo.wait',
    text: 'Make a todo wait; a running worker stops. Supply until, reviewAt or probe; they combine as below.\n\n- until, a condition: {pack: "coding", kind: "pr_merged", params: {urls: [...]}} with the exact PR URLs, ending on merge; kind "checks_passing" with the same params, ending when every named PR\'s CI passes (a PR with no CI never passes); {pack: "core", kind: "todo_done", params: {todoId}}; or {pack: "core", kind: "card_answered", params: {questionId}} for an open card of the same matter, ending when the human answers it. With until, reviewAt is the deadline when you are reminded if it has not ended (seven days by default); you are also reminded when a named PR closes without merging or the awaited todo is removed. The daemon verifies that the named condition exists and is still unmet before recording the wait. If the status read fails, retry the wait after the source is available. Repeating the same wait does not restart it.\n- reviewAt alone: an epoch time in milliseconds up to 30 days ahead, after which the todo resumes, for example a quota reset.\n- probe {every, ask}, alone or added to until, only when a started local Codex Desktop or Claude Desktop worker alone can observe the condition. every is 1–240 minutes; ask is a read-only check that reports only when the condition is met. Probes stop at reviewAt (by default one hour or four intervals, whichever is longer); then replan or set a new wait. On a report, check that the wait is still current before ending it.\n\nreason is what the human sees the step waiting for, so name that thing; pass reason null to stop waiting. For an unstarted step prefer after on neo.todo.edit. When the step needs the human, ask with neo.question.ask linked to it, or wait on a card that already asks them. While its worker is at a prompt, a new wait is refused with worker_at_prompt, which says how to relay it; stopping a wait is still accepted.',
  },
  {
    file: 'todo-operations.ts',
    name: 'neo.todo.remove',
    text: 'Remove a todo from an open matter you own, with the reason: this cancels or replaces it, started or not; neo.todo.done is for finished work. Its running session stops, unless the todo only follows a session the human tracked. replacedBy names the replacement: todos that waited for the removed one with after wait for the replacement instead, but a core.todo_done wait on it is not moved, and you are reminded. Without a replacement, dependents says what its unstarted dependents do: continue without it, or remove them and the unstarted steps behind them. Leave dependents out only when the human has not said; then nothing behind it starts, and deciding is your next step. Dependents that already started keep running.',
  },
  {
    file: 'todo-operations.ts',
    name: 'neo.todo.continue',
    text: "Send a started todo's session its next step. Coding work requires worker remotes matching the todo repository; mismatched or unknown remotes are refused. The todo goes back to doing until the session reports again, and a card it was waiting on closes with it. A pending relayed-session decision must be answered by the human before this todo can continue. An unstarted todo or settled matter returns a record without dispatching or approving a start. A failed todo gets a new attempt in place, keeping its todoId: its worker gets message, or its original instruction without one; with no worker its recorded target starts again. If that start returned start_uncertain, look for its session with work.find; only when none is open, pass noSession: true to start again. Only a failed todo may omit message.",
  },
];
let db: Awaited<ReturnType<typeof createTestDb>>;
let service: ReturnType<typeof createNeoService>;
let registry: ReturnType<typeof createOperationRegistry>;
beforeAll(async () => {
  db = await createTestDb();
  service = createNeoService(
    db,
    {} as SessionManager,
    { event: mock(() => {}) } as unknown as MessageHub,
    new InternalEventBus()
  );
  registry = createOperationRegistry(createNeoOperations(service));
});
afterAll(async () => {
  await service.dispose();
  db.close();
});
test.each(moved)('$name is loaded verbatim from the prompts package', ({ file, name, text }) => {
  expect(NEO_TOOL_DESCRIPTIONS[name]).toBe(text);
  expect(neoToolDescription(name)).toBe(text);
  expect(registry.get(name)?.description).toBe(text);
  const source = readFileSync(new URL(`../../../../src/lib/neo/${file}`, import.meta.url), 'utf8');
  expect(source).toContain(`description: neoToolDescription('${name}')`);
  expect(source).not.toContain(text);
});

test('the neo_todo edit signature shows real fields and hides the forbidden hold and wait', () => {
  const family = NEO_RESIDENT_FAMILIES.find(({ name }) => name === 'neo_todo')!;
  const heading = residentToolDescription(family, registry)
    .split('\n')
    .find((line) => line.startsWith('### edit '))!;
  expect(heading).toContain('### edit {todoId: string, title?: string');
  expect(heading).not.toContain('hold?');
  expect(heading).not.toContain('wait?');
  expect(heading).not.toContain(': any');
});

test('todo tools no longer promise cards the daemon stopped writing', () => {
  const described = (name: string) =>
    JSON.stringify(describeOperationDefinition(registry.get(name)!));
  expect(described('neo.todo.add')).not.toContain('Mark done and Remove');
  expect(described('neo.todo.add')).toContain('it is your turn');
  expect(described('neo.todo.remove')).not.toContain('the daemon then asks them');
  expect(described('neo.todo.remove')).toContain('deciding is your next step');
  expect(described('neo.todo.hold')).not.toContain('Why it must wait');
  expect(described('neo.todo.hold')).toContain(
    'Why the human sets this step aside; null releases it.'
  );
  expect(described('neo.todo.wait')).toContain('What this step waits for; null stops waiting.');
});
