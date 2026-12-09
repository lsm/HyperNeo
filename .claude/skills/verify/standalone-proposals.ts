import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });

async function start(root: string, phase: string) {
  const fromRoot = (path: string) => pathToFileURL(join(root, path)).href;
  const { createDaemonApp } = await import(fromRoot('packages/daemon/src/app.ts'));
  const { getConfig } = await import(fromRoot('packages/daemon/src/config.ts'));
  const { NeoMatterRepository } = await import(
    fromRoot('packages/daemon/src/storage/repositories/neo-matter-repository.ts')
  );
  const app = await createDaemonApp({
    config: {
      ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'workspace') }),
      disableWorktrees: true,
    },
    verbose: false,
  });
  try {
    await app.jobProcessor.stop();
    const db = app.db.getDatabase();
    const store = new NeoMatterRepository(db);
    const owner = { sessionId: 'synthetic-neo' };
    const card = { kind: 'yesno', text: 'Proceed with the release?', yesLabel: 'Proceed', noLabel: 'Decline' };
    const schema = db.prepare("SELECT name FROM sqlite_schema WHERE name = 'neo_matter_proposals'").get();
    if (phase === 'seed') {
      assert.equal(schema, null);
      store.askQuestion('existing-card', owner, card, 1);
      assert.equal(store.standaloneQuestions().length, 1);
      return { phase, cards: 1, proposalsTable: false };
    }

    assert.deepEqual(schema, { name: 'neo_matter_proposals' });
    assert.equal(db.prepare("SELECT input_message_id FROM neo_questions WHERE id = 'existing-card'").get()?.input_message_id, null);
    const { gatewayFor } = await import(fromRoot('packages/daemon/src/storage/db-gateway/db-gateway.ts'));
    const { neoMatterProposalReads, neoMatterProposalWrites } = await import(
      fromRoot('packages/daemon/src/storage/repositories/neo-matter-proposal-worker.ts')
    );
    const proposals = new neoMatterProposalWrites.Repository(db);
    const read = gatewayFor(db);
    const pending = (sessionId: string) =>
      read.call(neoMatterProposalReads, 'listPendingMatterProposals', sessionId);
    const draft = {
      title: 'Release',
      request: 'Review the release changes',
      topic: 'Release',
      projectId: 'synthetic-project',
      goalId: 'synthetic-goal',
      sourcePlan: null,
      desktopApps: [{ bundleId: 'org.example.app', name: 'Example', seen: 'all' }],
    };
    if (phase === 'upgrade') {
      store.inTransaction(() => {
        store.askQuestion('proposal-card', owner, card, 2);
        assert.equal(proposals.writeMatterProposal({ questionId: 'proposal-card', draft }), true);
      });
      assert.deepEqual((await pending(owner.sessionId)).map((proposal: { questionId: string }) => proposal.questionId), ['proposal-card']);
      assert.equal((await pending('other-neo')).length, 0);
      assert.throws(() => db.exec("UPDATE neo_matter_proposals SET title = 'Rewritten'"), /immutable_matter_proposal/);
    }
    const proposal = await read.call(neoMatterProposalReads, 'getMatterProposal', 'proposal-card');
    assert.deepEqual(proposal, { ...draft, ...owner, questionId: 'proposal-card', matterId: null, createdAt: 2 });
    const rollback = new Error('Roll back temporary acceptance fixture');
    assert.throws(() => store.inTransaction(() => {
      store.openMatter({
        id: 'accepted-matter',
        ...owner,
        projectId: null,
        originMessageId: null,
        title: draft.title,
        request: draft.request,
        createdAt: 3,
      });
      assert.equal(proposals.writeMatterProposal({ questionId: 'proposal-card', matterId: 'accepted-matter' }), true);
      assert.equal(proposals.writeMatterProposal({ questionId: 'proposal-card', matterId: 'accepted-matter' }), false);
      assert.equal(proposals.getMatterProposal('proposal-card').matterId, 'accepted-matter');
      assert.equal(proposals.listPendingMatterProposals(owner.sessionId).length, 0);
      throw rollback;
    }), (error) => error === rollback);
    assert.equal((await pending(owner.sessionId)).length, 1);
    const cards = store.standaloneQuestions();
    assert.deepEqual(cards.map((question: { id: string }) => question.id), ['existing-card', 'proposal-card']);
    assert.equal(store.listOpenMatters().length, 0);
    return { phase, cards: cards.length, matters: 0, proposals: 1, linkRollback: true, oldCardInputMessage: null, proposal };
  } finally {
    await app.cleanup();
  }
}

if (process.argv[2] === '--phase') {
  const phase = process.argv[4]!;
  const observed = await start(process.argv[3]!, phase);
  writeFileSync(join(run, 'evidence', `${phase}.json`), JSON.stringify(observed, null, 2));
  console.log(JSON.stringify(observed));
} else {
  const root = resolve(import.meta.dir, '../../..');
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  assert.equal(git('status', '--porcelain'), '', 'Commit before switching the owned checkout');
  const branch = git('symbolic-ref', '--short', 'HEAD');
  const head = git('rev-parse', 'HEAD');
  const base = git('rev-parse', 'origin/dev');
  git('merge-base', '--is-ancestor', base, head);
  const helper = join(run, 'standalone-proposals.ts');
  copyFileSync(import.meta.path, helper);
  try {
    for (const phase of ['seed', 'upgrade', 'restart']) {
      git('switch', '--detach', phase === 'seed' ? base : head);
      const child = spawnSync(process.execPath, [helper, '--phase', root, phase, run], { stdio: 'inherit' });
      assert.equal(child.status, 0, `${phase}: exit ${child.status}, signal ${child.signal}`);
    }
    const observed = (phase: string) => JSON.parse(readFileSync(join(run, 'evidence', `${phase}.json`), 'utf8'));
    assert.deepEqual({ ...observed('upgrade'), phase: 'restart' }, observed('restart'));
    console.log(JSON.stringify({ base, head, daemonStarts: 3, restartUnchanged: true }));
  } finally {
    git('switch', branch);
  }
}
