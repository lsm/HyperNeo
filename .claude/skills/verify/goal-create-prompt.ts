import { NeoHomeRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/home/repository.ts';
import { neoFolderPath } from '../../../packages/daemon/src/lib/neo/folder.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { neoRootFolderRead } from '../../../packages/daemon/src/storage/repositories/neo-root-folder-worker.ts';
import { neoTodoRunnerWrites } from '../../../packages/daemon/src/storage/repositories/neo-todo-runner-state.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { JobQueueRepository } from '../../../packages/daemon/src/storage/repositories/job-queue-repository.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { proposalQuestionId } from '../../../packages/daemon/src/lib/neo/proposal.ts';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { NEO_ROOT_PROMPT } from '../../../packages/prompts/src/mod.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { previewGoal, MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
for (const name of ['data', 'bin', 'evidence']) mkdirSync(join(run, name), { recursive: true });
copyFileSync(new URL('./gh-stub.sh', import.meta.url), join(run, 'bin/gh'));
process.env.PATH = `${join(run, 'bin')}:${process.env.PATH}`;
const evidence: Record<string, unknown> = {};
const until = async <T>(read: () => T | null | undefined | false, what: string): Promise<T> => {
  for (let i = 0; i < 150; i++) {
    const value = read();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
};

const instruction = NEO_ROOT_PROMPT.split(/(?<=\.)\s/).find((sentence) => sentence.includes('goal.session.create'));
assert(instruction, 'Neo’s root prompt has no goal.session.create instruction');
for (const part of ["doneTest:<the human's done-when>", 'planner:{provider,model,effort}', 'sink:{id:"neo.todo"', 'verb:"start"', 'adapter:"hyperneo"']) assert(instruction.includes(part), `the instruction lacks ${part}`);
for (const stale of ['cadence', 'nudgeEvery']) assert(!instruction.includes(stale), `the instruction still names ${stale}`);
evidence.instruction = instruction;

writeFileSync(join(run, 'home/.gitconfig'), '[user]\n name = Goal Preview\n email = verify@example.invalid\n');
const app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }), disableWorktrees: true }, verbose: false });
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({ url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false, createSocket: (url) => createLocalSocket(url, join(run, 'data/local-rpc.credential')) });
try {
  assert.notEqual(app.server.port, 8399);
  hub.registerTransport(transport);
  await transport.initialize();
  const call = (name: string, input: unknown = {}) => hub.request<any>('operation.invoke', { name, input });
  const ownerSessionId = (await call('neo.open')).sessionId;
  assert(ownerSessionId);
  const db = app.db.getDatabase();
  const config = JSON.parse((db.prepare('SELECT config FROM sessions WHERE id = ?').get(ownerSessionId) as { config: string }).config);
  const provider = config.provider ?? 'anthropic';
  const effort = config.thinkingLevel ?? 'off';
  const askId = crypto.randomUUID();
  const store = new NeoAskTodoRepository(db);
  store.openMatter({ id: askId, goalId: null, sessionId: ownerSessionId, projectId: null, originMessageId: null, title: 'Ten paying users', request: 'Reach ten paying users', createdAt: Date.now() });
  const planner = { provider, model: config.model, effort };
  const sink = { id: 'neo.todo', settings: { target: { verb: 'start', adapter: 'hyperneo', provider, model: config.model, effort } } };
  const draft = { ownerSessionId, title: 'Incomplete goal', doneTest: 'Ten invoices paid' };
  const incomplete = async (settings: object) =>
    call('goal.session.create', { ...draft, ...settings }).catch((error: Error) => ({ error: error.message }));
  const missingPlanner = await incomplete({ sink });
  const missingSink = await incomplete({ planner });
  const missingStandard = await call('goal.session.create', { ownerSessionId, title: draft.title, planner, sink });
  const goalsAfterRejections = await call('goal.session.list', { ownerSessionId });
  evidence.rejections = { missingPlanner, missingSink, missingStandard, goals: goalsAfterRejections.goals };
  assert.match(missingPlanner.error ?? '', /planner is required/i, JSON.stringify(missingPlanner));
  assert.match(missingSink.error ?? '', /sink is required/i, JSON.stringify(missingSink));
  assert.equal(missingStandard.accepted, false);
  assert.match(missingStandard.reason, /^done_test_required:/);
  assert.deepEqual(goalsAfterRejections.goals, []);
  const approval = proposalQuestionId(askId);
  store.askQuestion(approval, askId, {text:'Start work?', kind:'yesno', options:null, multiple:false, noLabel:null, yesLabel:null}, Date.now());
  const pending = await call('goal.session.create', { ...draft, planner, sink, askId });
  evidence.pending = pending;
  assert.equal(pending.accepted, false, 'an unaccepted matter started a goal');
  assert.match(pending.reason, /^ask_not_accepted:/);
  assert.equal(store.getMatter(askId)?.goalId, null);
  assert.deepEqual((await call('goal.session.list', {ownerSessionId})).goals, []);
  const approved = await call('neo.question.answer', {questionId:approval, answer:'yes'});
  assert(approved.ok, JSON.stringify(approved));
  console.log('PASS the unaccepted matter created zero goals and kept the original approval card');
  const step = store.addTodo(crypto.randomUUID(), askId, {
    title: 'Count payments', doneWhen: 'Report ready', check: null, instruction: null, named: null,
  }, Date.now());
  const bounded = process.argv.includes('cap');
  const preview = async () => {
    const { entry } = await call('neo.matter.read', { matterId: askId });
    return previewGoal({
      sessionId: ownerSessionId,
      destination: { kind: 'existing', matterId: askId },
      entry,
      draft: {
        title: 'Ten paying users', doneTest: 'Ten invoices paid',
        evidence: 'Paid invoices', firstAction: 'Count existing payments',
        resources: 'Read-only invoice report', limits: 'One report',
        ...(bounded ? { stepLimit: 1 } : {}),
        stopConditions: 'Ask before contacting anyone', reporting: 'When met or blocked',
      },
    });
  };
  const before = await preview();
  assert(before.kind === 'preview', JSON.stringify(before));
  assert.equal(before.matter?.title, 'Ten paying users');
  assert.deepEqual(before.matter?.open.map((todo) => todo.id), [step.id]);
  assert.deepEqual((await call('goal.session.list', { ownerSessionId })).goals, []);
  const { title, doneTest } = before.preview.fields;
  const home = await call('neo.home.init');
  assert(home.ok, JSON.stringify(home));
  const path = `goals/${askId}/mandate.md`;
  if (bounded) assert.equal(before.preview.fields.stepLimit, 1);
  const content = JSON.stringify(before.preview, null, 2) + '\n';
  const sha256 = createHash('sha256').update(content).digest('hex');
  const option = 'Approve these goal limits';
  for (const document of ['Ten invoices paid', undefined]) {
    const bytes = document ?? 'Follow ten invoices';
    const digest = createHash('sha256').update(bytes).digest('hex');
    const card = await call('neo.question.ask', {
      askId, kind: 'choice', options: [option], confirm: { path, sha256: digest }, document,
      text: `Approve ten invoices?\nPath: ${path}\nSHA-256: ${digest}`,
      retireWhen: { pack: 'core', kind: 'evidence', params: { path: join(run, 'unused') } },
    });
    assert(card.question?.id, JSON.stringify(card));
    const questionId = card.question.id;
    assert((await call('neo.question.answer', { questionId, answer: [option] })).ok);
    const legacy = await call('neo.home.save', { path, content: bytes, questionId, message: 'Record limits' });
    assert(legacy.ok && legacy.commit, JSON.stringify(legacy));
    const denied = await call('goal.session.create', { ownerSessionId, askId, title, doneTest: 'Twenty invoices paid', planner, sink, mandateRef: path, mandateRev: legacy.commit });
    console.log('Unstructured confirmation accepted:', denied.accepted);
    assert.equal(denied.reason, 'goal_preview_invalid');
    assert.deepEqual((await call('goal.session.list', { ownerSessionId })).goals, []);
  }
  const proposal = await call('neo.question.ask', {
    askId, kind: 'choice', options: [option], confirm: { path, sha256 },
    document: content,
    text: `Follow "${title}" until ${doneTest}? ${before.preview.fields.limits}. ${before.preview.fields.stopConditions}.\nPath: ${path}\nSHA-256: ${sha256}`,
    retireWhen: { pack: 'core', kind: 'evidence', params: { path: join(run, 'unused') } },
  });
  assert(proposal.question?.id, JSON.stringify(proposal));
  const questionId = proposal.question.id;
  const save = (bytes: string) => call('neo.home.save', { path, content: bytes, questionId, message: 'Confirm goal limits' });
  const pendingSave = await save(content);
  assert.match(pendingSave.reason, /^confirmation_required:/);
  const answer = await call('neo.question.answer', {questionId, answer: [option]});
  assert(answer.ok, JSON.stringify(answer));
  const confirmed = await call('neo.question.get', {questionId});
  assert.equal(confirmed.answeredByHuman, true, JSON.stringify(confirmed));
  assert.equal(confirmed.question.answeredBy, 'button');
  assert.equal(confirmed.question.document, content.trimEnd());
  const changed = await save(content.replace('One report', 'Unlimited reports'));
  assert.match(changed.reason, /^confirmation_required:/);
  assert.deepEqual((await call('goal.session.list', { ownerSessionId })).goals, []);
  const previous = await call('neo.home.save', { path: 'notes/baseline.md', content: 'Baseline', message: 'Record baseline' });
  assert(previous.ok && previous.commit, JSON.stringify(previous));
  const saved = await save(content);
  assert(saved.ok && saved.commit, JSON.stringify(saved));
  const read = await call('neo.home.read', { path });
  assert.equal(read.content, content);
  assert.equal(read.sha256, sha256);
  const base = { ownerSessionId, askId, title, doneTest, planner, sink, mandateRef: path, mandateRev: saved.commit };
  if (bounded) {
    for (const input of [base, { ...base, stepLimit: 2 }]) {
      const refused = await call('goal.session.create', input);
      assert.equal(refused.reason, 'goal_preview_changed', JSON.stringify(refused));
    }
    assert.deepEqual((await call('goal.session.list', {ownerSessionId})).goals, []);
    console.log('PASS: omitted and increased step limits created zero goals');
  }
  const request = bounded ? { ...base, stepLimit: 1 } : base;
  const revised = await call('goal.session.create', { ...request, doneTest: 'Twenty invoices paid' });
  const revisedCount = (await call('goal.session.list', { ownerSessionId })).goals.length;
  console.log('Goals created after changing the approved finish condition:', revisedCount);
  assert.equal(revisedCount, 0, 'Changed finish condition started a goal without a revised preview');
  assert.equal(revised.reason, 'goal_preview_changed');
  const missingRevision = await call('goal.session.create', { ...request, mandateRev: null });
  assert.equal(missingRevision.reason, 'goal_preview_changed', 'A confirmed preview requires a saved revision');
  assert.equal((await call('goal.session.list', { ownerSessionId })).goals.length, 0);
  const outdated = await call('goal.session.create', { ...request, mandateRev: previous.commit });
  assert.equal(outdated.reason, 'goal_preview_changed', 'An earlier revision does not contain the approved document');
  assert.equal((await call('goal.session.list', { ownerSessionId })).goals.length, 0);
  const approveRevision = async (document: string) => {
    const digest = createHash('sha256').update(document).digest('hex');
    const card = await call('neo.question.ask', {
      askId, kind: 'choice', options: [option], confirm: { path, sha256: digest }, document,
      text: `Confirm the revised limits?\nPath: ${path}\nSHA-256: ${digest}`,
      retireWhen: { pack: 'core', kind: 'evidence', params: { path: join(run, 'unused') } },
    });
    assert(card.question?.id, JSON.stringify(card));
    const questionId = card.question.id;
    assert((await call('neo.question.answer', { questionId, answer: [option] })).ok);
    return () => call('neo.home.save', { path, content: document, questionId, message: 'Revise goal limits' });
  };
  const narrowed = await approveRevision(content.replace('One report', 'No reports'));
  const newLimits = await narrowed();
  assert(newLimits.ok && newLimits.commit !== saved.commit, JSON.stringify(newLimits));
  const restore = await approveRevision(content);
  const stale = await call('goal.session.create', request);
  assert.equal(stale.reason, 'goal_preview_changed', 'The approved file differs from the current committed limits');
  assert.deepEqual((await call('goal.session.list', { ownerSessionId })).goals, []);
  const restored = await restore();
  assert(restored.ok && restored.commit !== newLimits.commit, JSON.stringify(restored));
  evidence.revision = { changed: newLimits.commit, refused: stale.reason, restored: restored.commit };
  console.log('PASS: an earlier approved revision could not start work under different committed limits');
  const unrelated = await call('neo.home.save', { path: 'notes/baseline.md', content: 'Checked', message: 'Check baseline' });
  assert(unrelated.ok && unrelated.commit !== saved.commit);
  const current = { ...request, mandateRef: path + '#adoption', mandateRev: restored.commit };
  const editAtStart = process.argv.includes('edit-at-start');
  if (editAtStart) await app.jobProcessor.stop();
  const [created, retry] = await Promise.all([call('goal.session.create', current), call('goal.session.create', current)]);
  assert.deepEqual(retry, created);
  if (bounded) assert.equal(created.goal?.stepLimit, 1, JSON.stringify(created));
  assert.equal(created.goal?.mandateRev, restored.commit, JSON.stringify(created));
  assert.equal(created.goal.mandateRef, current.mandateRef);
  evidence.mandate = { questionId, sha256, saved, pendingSave, changed, goalId: created.goal.id };
  console.log('PASS: open and changed mandate saves refused, one confirmed revision read back and linked on two accepts');
  assert(created.accepted, JSON.stringify(created));
  const goalId = created.goal.id;
  const after = await preview();
  assert.deepEqual(after, { kind: 'open_goal', goalId });
  evidence.preview = { before, goalsBeforeCreate: 0, after };
  assert.equal(created.goal.doneTest, 'Ten invoices paid');
  assert.deepEqual({ planner: created.goal.planner, sink: created.goal.sink }, { planner, sink });
  assert.equal((db.prepare('SELECT goal_id AS goalId FROM neo_matters WHERE id = ?').get(askId) as { goalId: string }).goalId, goalId);
  const rounds = () => db.prepare('SELECT number FROM goal_rounds WHERE goal_id = ?').all(goalId);
  if (editAtStart) {
    const git = Bun.which('git')!;
    const marker = join(run, 'reading');
    const release = join(run, 'edited');
    writeFileSync(join(run, 'bin/git'), `#!/bin/sh
case "$*" in
  *"show "*mandate.md*)
    touch "${marker}"
    n=0
    while [ ! -f "${release}" ] && [ "$n" -lt 100 ]; do sleep 0.05; n=$((n+1)); done ;;
esac
exec "${git}" "$@"
`, { mode: 0o755 });
    app.jobProcessor.start();
    await until(() => existsSync(marker), 'the automated brief read');
    try {
      const edit = await call('goal.session.update', { ownerSessionId, goalId, doneTest: 'Require a fresh measurement' });
      assert(edit.accepted, JSON.stringify(edit));
    } finally {
      writeFileSync(release, '');
    }
    const result = await until(() => db.prepare(`SELECT status, error, retry_count AS retries FROM job_queue
      WHERE queue = 'goal.round.start' AND status IN ('completed','dead','failed') ORDER BY rowid LIMIT 1`).get(), 'the original start job') as {status: string; error: string; retries: number};
    console.log('First start job after concurrent edit:', result.status, result.error);
    assert.equal(result.status, 'completed');
    assert.equal(result.retries, 0, 'A concurrent edit forced a whole job retry');
    const messages = db.prepare(`SELECT json_extract(payload, '$.message.message.content') AS prompt
      FROM job_queue WHERE queue = 'mailbox' AND json_extract(payload, '$.messageUuid') =
      (SELECT 'goal-round:' || id FROM goal_rounds WHERE goal_id = ? AND number = 1)`).all(goalId) as {prompt: string}[];
    assert.equal(messages.length, 1);
    assert(messages[0].prompt.includes('Require a fresh measurement'));
    evidence.edited = { result, count: messages.length };
    console.log('PASS: the original round delivered one updated prompt');
  } else {
  await until(() => rounds().length === 1, 'round 1 of the goal Neo created as its prompt says');
  const first = db.prepare('SELECT id FROM goal_rounds WHERE goal_id = ?').get(goalId) as { id: string };
  const brief = await call('goal.round.brief', { roundId: first.id });
  assert(brief.accepted, JSON.stringify(brief));
  const missing = Object.entries(before.preview.fields).filter(([,value]) => !brief.brief.includes(value)).map(([key]) => key);
  evidence.roundBrief = { missing, text: brief.brief };
  console.log('Confirmed fields missing from first planner brief:', missing.join(', ') || 'none');
  assert.deepEqual(missing, []);
  const delivery = db.prepare(`SELECT json_extract(payload, '$.message.message.content') AS prompt
    FROM job_queue WHERE queue = 'mailbox' AND json_extract(payload, '$.to.sessionId') = ?
    AND json_extract(payload, '$.messageUuid') = ?`);
  const prompt = await until(
    () => (delivery.get(first.id, 'goal-round:' + first.id) as { prompt: string } | null)?.prompt,
    'the first isolated planner prompt'
  );
  assert(prompt.includes(brief.brief), 'The planner did not receive the confirmed brief');
  evidence.planner = { isolated: first.id !== ownerSessionId, confirmed: true };
  assert.notEqual(first.id, ownerSessionId);
  console.log('PASS: the isolated planner mailbox received the complete confirmed brief');
  const newer = await approveRevision(content.replace('One report', 'Three reports'));
  const staleBrief = await call('goal.round.brief', { roundId: first.id });
  assert(staleBrief.accepted);
  assert(!staleBrief.brief.includes('One report') && !staleBrief.brief.includes('Three reports'));
  assert(staleBrief.brief.includes('Confirmed preview unavailable'));
  const revised = await newer();
  assert(revised.ok);
  const replaced = await call('goal.round.brief', { roundId: first.id });
  assert(replaced.accepted && replaced.brief.includes('Confirmed preview unavailable'));
  assert(!replaced.brief.includes('One report') && !replaced.brief.includes('Three reports'));
  console.log('PASS: changed approval withheld both superseded and unlinked limits');
  const roundSession = first.id;
  let revision = brief.revision;
  const submit = () => invokeOperation(app.sessionManager.getOperationRegistry(), 'goal.round.step', {
    roundId: first.id, revision, note: 'Read one report', summary: 'Awaiting count',
    measure: { observed: 'No reading yet', verdict: 'unknown', from: [] },
    steps: [{ title: 'Read report', doneWhen: 'Counted', instruction: 'Review one report', plan: false }],
  }, {source: 'mcp', sessionId: roundSession, ...app.sessionManager.resolveCallerScope(roundSession)});
  const next = await submit();
  assert.equal(next.kind, 'completed', JSON.stringify(next));
  const work = db.prepare('SELECT id FROM goal_steps WHERE goal_id = ?').all(goalId);
  console.log('New steps after mandate change:', work.length, JSON.stringify(next));
  assert.equal(work.length, 0);
  assert.match(JSON.stringify(next), /goal_preview_changed/);
  const ask = process.argv.includes('ask');
  if (process.argv.includes('fresh')) {
    const edited = await call('goal.session.update', {ownerSessionId, goalId, mandateRev: revised.commit});
    assert(edited.accepted, JSON.stringify(edited));
    const latest = await call('goal.round.brief', {roundId: first.id});
    assert(latest.accepted && latest.brief.includes('Three reports'));
    revision = latest.revision;
    console.log('Planner read revised limits before submitting', revision);
  } else if (!ask) {
    const originalLimits = await approveRevision(content);
    assert((await originalLimits()).ok);
    const note = await call('neo.home.save', { path: 'notes/check.md', content: 'Checked', message: 'Update an unrelated note' });
    assert(note.ok);
  }
  if (!ask) await app.jobProcessor.stop();
  const recovery = ask
    ? await invokeOperation(app.sessionManager.getOperationRegistry(), 'goal.round.ask', {
        roundId: first.id, revision: brief.revision, note: 'Confirm limits', summary: 'Awaiting limits',
        question: 'Which invoice report should I check?', measure: { observed: 'No reading yet', verdict: 'unknown', from: [] },
      }, {source: 'mcp', sessionId: roundSession, ...app.sessionManager.resolveCallerScope(roundSession)})
    : await submit();
  assert(recovery.kind === 'completed' && recovery.value.accepted, JSON.stringify(recovery));
  const count = db.prepare('SELECT id FROM goal_steps WHERE goal_id = ?').all(goalId).length;
  assert.equal(count, ask ? 0 : 1);
  console.log('PASS recovery:', recovery.value.outcome, 'steps:', count);
  if (!ask) {
    const queued = () => db.prepare('SELECT id, status, outcome, note, handoff, sink_ref AS sinkRef FROM goal_steps WHERE goal_id = ?').get(goalId) as Record<string, string>;
    const prior = store.listTodos(askId).length;
    assert.equal(queued().sinkRef, null);
    const keep = process.argv.includes('keep');
    const pause = process.argv.includes('pause');
    const changeStatus = (status: string) => call('goal.session.update', {ownerSessionId, goalId, status});
    if (pause) assert((await changeStatus('paused')).accepted);
    const claim = process.argv.includes('claim');
    if (claim) {
      store.addTodo('queued-step', askId, {
        approvedAt: Date.now(), dependsOn: [], title: 'Read report', doneWhen: 'Counted',
        check: { pack: 'core', kind: 'goal_step', params: { stepId: queued().id, doneWhen: 'Counted' } },
        instruction: 'Read report', named: null,
      }, Date.now());
    }
    if (!keep) {
      const reduced = await approveRevision(content.replace('One report', 'No more reports'));
      const saved = await reduced();
      assert(saved.ok);
      if (process.argv.includes('repin')) {
        const updated = await call('goal.session.update', {ownerSessionId, goalId, mandateRev: saved.commit});
        assert(updated.accepted, JSON.stringify(updated));
        assert.equal(updated.goal.mandateRev, saved.commit);
        console.log('Changed linked revision before dispatch');
      }
    }
    if (process.argv.includes('unchanged')) {
      const updated = await call('goal.session.update', { ownerSessionId, goalId, mandateRef: created.goal.mandateRef, mandateRev: created.goal.mandateRev, summary: 'Same limits' });
      assert(updated.accepted, JSON.stringify(updated));
    }
    if (process.argv.includes('legacy')) {
      const edits = db.prepare("UPDATE goal_events SET detail = json_remove(detail, '$.revision') WHERE goal_id = ? AND kind = 'edit' AND json_type(detail, '$.mandateRev') IS NOT NULL").run(goalId);
      assert(edits.changes > 0);
      console.log('Restored pre-upgrade limit edits:', edits.changes);
    }
    if (claim) new NeoTodoSessionRepository(db).create('queued-step', { verb: 'start', adapter: 'hyperneo', provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' });
    if (claim && pause) {
      db.prepare('UPDATE goal_steps SET sink_ref = ? WHERE id = ?').run('queued-step',queued().id);
      const task = () => store.getTodo('queued-step')!;
      assert.equal(task().startedAt,null);
      app.jobProcessor.start();
      assert((await changeStatus('active')).accepted);
      try {
        await until(() => task().startedAt !== null || task().state !== 'todo' || queued().outcome,'a claim or a visible reason for the held task');
      } finally {
        console.log('Resume after claim hold:', task().state, task().startedAt, task().blockedReason,JSON.stringify(queued()));
      }
      assert.equal(task().startedAt !== null,keep);
      if (!keep) {
        assert.equal(task().state, 'blocked');
        assert.match(task().blockedReason ?? '', /goal limits/);
        await until(() => queued().outcome === 'failed', 'stale task report');
        assert.match(queued().handoff, /goal limits/);
        console.log('Held task report:', JSON.stringify(queued()));
      }
    } else if (claim) {
      db.prepare('UPDATE goal_steps SET sink_ref = ? WHERE id = ?').run('queued-step', queued().id);
      const item = store.getTodo('queued-step')!;
      const root = (await app.db.gateway.run(neoRootFolderRead, null)) ?? neoFolderPath();
      const repo = new NeoHomeRepository(root, new NeoRepository(db), store);
      store.withCommittedHomeDocument = (path, revision, use) => repo.withCommittedDocument(path, revision, use);
      const outcome = await store.withStepMandate(item.check,
        (saved) => app.db.gateway.call(neoTodoRunnerWrites, 'claim', item.id, Date.now(), null, undefined, saved));
      if (!keep) assert.equal(outcome.reason, 'goal_preview_changed');
      console.log('Worker claim after limit change:', outcome.ok, outcome.reason);
      assert.equal(outcome.ok, keep);
      if (!keep) {
        const refused = store.getTodo(item.id)!;
        assert.equal(refused.startedAt, null);
        assert.equal(refused.state, 'blocked');
        app.jobProcessor.start();
        await until(() => queued().outcome === 'failed', 'the refusal report');
        assert.match(queued().handoff, /goal limits/);
        console.log('PASS refused task reported:', queued().handoff);
      }
    } else {
      app.jobProcessor.start();
      if (pause) {
        await until(() => queued().note?.startsWith('goal_inactive:') || queued().sinkRef || queued().outcome, 'pause gate');
        console.log('Queued while paused:', JSON.stringify(queued()));
        assert.match(queued().note, /^goal_inactive:/);
        assert.equal(store.listTodos(askId).length, prior);
        assert((await changeStatus('active')).accepted);
      }
      await until(() => Boolean(queued().sinkRef || queued().outcome), 'the queued step receipt');
      const added = store.listTodos(askId).length - prior;
      console.log('Worker tasks created after queue release:', added, JSON.stringify(queued()));
      evidence.queued = {keep, added, receipt: queued()};
      assert.equal(added, keep ? 1 : 0);
      if (!keep) assert.match(JSON.stringify(queued()), /goal_preview_changed/);
      const receipt = queued();
      const jobs = new JobQueueRepository(db);
      const replay = jobs.enqueue({queue:'goal.step.submit', payload:{stepId:receipt.id,goalId}, maxRetries:5});
      await until(() => jobs.getJob(replay.id)?.status === 'completed', 'replayed step submission');
      assert.deepEqual(queued(), receipt);
      assert.equal(store.listTodos(askId).length - prior, added);
      console.log('PASS: replay kept the original receipt and added no work');
    }
  }
  const state = await call('goal.state.get', {goalId});
  evidence.created = { doneTest: created.goal.doneTest, planner: created.goal.planner, sink: created.goal.sink, askId, place: state.place, rounds: rounds() };
  console.log(`PASS missing fields refused=3; goals created by refusals=0; goals with the human's done-when linked to an ask and in round 1=1. ${run}/evidence/goal-create-prompt.json`);
  }
} finally {
  writeFileSync(join(run, 'evidence/goal-create-prompt.json'), JSON.stringify(evidence, null, 2));
  await transport.close();
  await app.cleanup();
}
