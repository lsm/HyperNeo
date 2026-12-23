import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { proposalQuestionId } from '../../../packages/daemon/src/lib/neo/proposal.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
for (const name of ['data', 'bin', 'evidence']) mkdirSync(join(run, name), { recursive: true });
copyFileSync(new URL('./gh-stub.sh', import.meta.url), join(run, 'bin/gh'));
process.env.PATH = `${join(run, 'bin')}:${process.env.PATH}`;
writeFileSync(join(run, 'home/.gitconfig'), '[user]\n name = Goal Limit\n email = verify@example.invalid\n');

async function open() {
  const app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }), disableWorktrees: true }, verbose: false });
  assert.notEqual(app.server.port, 8399);
  const hub = new MessageHub({ defaultSessionId: 'global' });
  const transport = new WebSocketClientTransport({ url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false, createSocket: (url) => createLocalSocket(url, join(run, 'data/local-rpc.credential')) });
  hub.registerTransport(transport);
  await transport.initialize();
  return {
    app,
    call: (name: string, input: unknown = {}) => hub.request<any>('operation.invoke', { name, input }),
    close: async () => {
      await transport.close();
      await app.cleanup();
    },
  };
}

const evidence: Record<string, unknown> = {};
let daemon: Awaited<ReturnType<typeof open>> | undefined;
try {
  daemon = await open();
  const ownerSessionId = (await daemon.call('neo.open')).sessionId;
  const askId = crypto.randomUUID();
  const store = new NeoAskTodoRepository(daemon.app.db.getDatabase());
  store.openMatter({ id: askId, goalId: null, sessionId: ownerSessionId, projectId: null, originMessageId: null, title: 'Ten paying users', request: 'Reach ten paying users', createdAt: Date.now() });
  const approval = proposalQuestionId(askId);
  store.askQuestion(approval, askId, { text: 'Start work?', kind: 'yesno', options: null, multiple: false, noLabel: null, yesLabel: null }, Date.now());
  assert((await daemon.call('neo.question.answer', { questionId: approval, answer: 'yes' })).ok);
  assert((await daemon.call('neo.home.init')).ok);

  const path = `goals/${askId}/mandate.md`;
  const fields = {
    title: 'Ten paying users', doneTest: 'Ten invoices paid', evidence: 'Paid invoices',
    firstAction: 'Count payments', resources: 'Read only', limits: 'One report',
    stopConditions: 'Before contacting anyone', reporting: 'When met',
  };
  const approveLimits = async (limit: { stepLimit?: number }) => {
    const content = JSON.stringify({ destination: { kind: 'existing', matterId: askId }, fields: { ...fields, ...limit } }, null, 2) + '\n';
    const sha256 = createHash('sha256').update(content).digest('hex');
    const card = await daemon!.call('neo.question.ask', {
      askId, kind: 'choice', options: ['Approve'], confirm: { path, sha256 }, document: content,
      text: `Approve these limits?\nPath: ${path}\nSHA-256: ${sha256}`,
      retireWhen: { pack: 'core', kind: 'evidence', params: { path: join(run, 'unused') } },
    });
    assert(card.question?.id, JSON.stringify(card));
    const questionId = card.question.id;
    assert((await daemon!.call('neo.question.answer', { questionId, answer: ['Approve'] })).ok);
    const saved = await daemon!.call('neo.home.save', { path, content, questionId, message: 'Record limits' });
    assert(saved.ok && saved.commit, JSON.stringify(saved));
    return saved.commit as string;
  };

  const revision = await approveLimits({ stepLimit: 1 });
  await daemon.close();
  daemon = undefined;
  daemon = await open();

  const request = {
    ownerSessionId, askId, title: fields.title, doneTest: fields.doneTest, mandateRef: path, mandateRev: revision,
    planner: { provider: 'anthropic', model: 'sonnet', effort: 'off' },
    sink: { id: 'neo.todo', settings: {} },
  };
  const created = await daemon.call('goal.session.create', request);
  evidence.created = created;
  console.log('Create after restart:', JSON.stringify({ accepted: created.accepted, reason: created.reason, stepLimit: created.goal?.stepLimit }));
  assert(created.accepted, created.reason);
  assert.equal(created.goal.stepLimit, 1);
  assert.deepEqual(await daemon.call('goal.session.create', request), created);
  const goalId = created.goal.id;

  const db = daemon.app.db.getDatabase();
  let round: { id: string } | null = null;
  for (let i = 0; i < 150 && !round; i++) {
    round = db.prepare('SELECT id FROM goal_rounds WHERE goal_id = ?').get(goalId) as { id: string } | null;
    if (!round) await new Promise((r) => setTimeout(r, 100));
  }
  assert(round, 'no round opened');
  const revised = await approveLimits({});
  assert((await daemon.call('goal.session.update', { ownerSessionId, goalId, mandateRev: revised })).accepted);
  const brief = await daemon.call('goal.round.brief', { roundId: round.id });
  assert(brief.accepted, JSON.stringify(brief));
  evidence.brief = brief.brief;
  assert(brief.brief.includes('Confirmed preview (context only):'), brief.brief);
  assert(brief.brief.includes('Steps remaining: 1 of 1'), brief.brief);
  console.log('PASS: the step limit approved before the restart stayed on the goal, also after a newer approval without one');
} finally {
  writeFileSync(join(run, 'evidence/goal-approved-step-limit.json'), JSON.stringify(evidence, null, 2));
  await daemon?.close();
}
