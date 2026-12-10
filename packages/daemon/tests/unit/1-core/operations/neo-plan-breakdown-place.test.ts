import { describe, expect, test } from 'bun:test';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { CodingPrLedgerRepository } from '../../../../src/lib/neo/packs/coding/pr-ledger.ts';
import { breakdownId } from '../../../../src/lib/neo/plan-breakdown.ts';
import { saveNeoPackPreference } from '../../../../src/lib/neo/preferences.ts';
import { NeoMatterRepository } from '../../../../src/storage/repositories/neo-matter-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

describe('plan breakdown steps', () => {
  test('start in the place the design plan was given', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db, () => {});
      createTables(db);
      createCodingPackTables(db);
      const store = new NeoMatterRepository(db);
      const sessions = new NeoTodoSessionRepository(db);
      const repo = 'synthetic/app';
      const revision = 'a'.repeat(40);
      saveNeoPackPreference(db, 'coding', { kind: 'global', key: '' }, 'watchedRepos', [repo], 1);
      new CodingPrLedgerRepository(db).replace(
        repo,
        [
          {
            repo,
            number: 1,
            title: 'Design',
            branch: 'design',
            head: revision,
            state: 'approved_green',
            closedAt: null,
          },
        ],
        1
      );
      store.openMatter({
        id: 'ask',
        projectId: null,
        sessionId: 'neo',
        originMessageId: null,
        title: 'Design',
        request: 'Design then build.',
        createdAt: 1,
      });
      const check = {
        pack: 'coding',
        kind: 'pr_merged',
        params: { urls: [`https://github.com/${repo}/pull/1`] },
      };
      const text = { title: 'Design', doneWhen: 'Merged', instruction: 'Design it.', named: null };
      const plan = store.addTodo('plan', 'ask', { ...text, check, plan: true, approvedAt: 1 }, 1);
      const place = { machine: 'synthetic-machine', folder: '/synthetic/app', name: 'app' };
      sessions.create(plan.id, { verb: 'start', adapter: 'claude-desktop', place });
      const line = { provider: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium' };
      expect(store.queueBreakdown(plan.id, revision, plan.updatedAt, 'Draft.', line, 2)).toBe(true);
      const job = breakdownId(plan.id, revision);
      const worker = { adapter: 'hyperneo' as const, id: 'drafter' };
      sessions.bind(job, worker, 3);
      const step = { ...text, id: 'build', check: null, dependsOn: [plan.id] };
      const left = { state: 'leftovers' as const, paths: ['draft.md'], count: 1 };
      expect(
        store.recordBreakdown(job, plan.updatedAt, worker, [step], line, 4, left)
      ).toMatchObject({
        todo: { id: job, state: 'blocked' },
        leftovers: expect.stringContaining('draft.md'),
      });
      expect(store.getTodo(job)).toMatchObject({ state: 'blocked', blockedBy: 'worktree' });
      expect(sessions.get('build')).toEqual({ verb: 'start', adapter: 'hyperneo', ...line, place });
    } finally {
      db.close();
    }
  });
});
