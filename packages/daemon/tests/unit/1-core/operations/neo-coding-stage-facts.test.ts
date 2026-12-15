import { describe, test, expect } from 'bun:test';
import { THINKING_LABELS } from '@hyperneo/shared/thinking';
import { withCodingWorkerProvenance } from '../../../../src/lib/neo/packs/coding/worker-provenance.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import {
  CodingPrLedgerRepository,
  reconcileCodingPrLedger,
} from '../../../../src/lib/neo/packs/coding/pr-ledger.ts';
import { CodingTodoPrRepository } from '../../../../src/lib/neo/packs/coding/todo-prs.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { CodingStageFact } from '../../../../src/lib/neo/packs/coding/stage-facts.ts';

const url = 'https://github.com/synthetic/stages/pull/7';
const reviewer = {
  kind: 'agent',
  id: 'reviewer-1',
  model: 'claude-opus-5-5',
  harness: 'Harness B',
} as const;
const fact: CodingStageFact = {
  url,
  head: 'head-a',
  stage: 'review',
  actor: reviewer,
  verdict: 'pass',
  acceptanceContract: 'artifact:acceptance-7',
  evidence: ['https://ci.example/run/7'],
};
function setup() {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  createCodingPackTables(db);
  db.exec(
    "INSERT INTO neo_matters (id, session_id, title, request, created_at, updated_at) VALUES ('ask-7', 'synthetic', 'Stages', 'Stages', 1, 1)"
  );
  const ledger = new CodingPrLedgerRepository(db);
  const provenance = async (...args: Parameters<typeof ledger.reviewerPolicyCurrent>) =>
    (await ledger.reviewerPolicyCurrent(...args)).provenance;
  return { db, ledger, provenance, todos: new CodingTodoPrRepository(db) };
}
const row = (head: string) => ({
  repo: 'synthetic/stages',
  number: 7,
  title: 'Stage facts',
  branch: 'stages',
  head,
  state: 'waiting_human' as const,
  closedAt: null,
});

describe('coding stage facts', () => {
  test('shares both stage outcomes with the todo and invalidates them on a ledger push', () => {
    const { db, ledger, todos } = setup();
    try {
      db.prepare(
        "INSERT INTO neo_todos (id, matter_id, position, title, done_when, state, created_at, updated_at) VALUES ('todo-7', 'ask-7', 1, 'Stages', 'Merged', 'doing', 1, 1)"
      ).run();
      db.prepare('UPDATE neo_todos SET check_json = ? WHERE id = ?').run(
        JSON.stringify({ pack: 'coding', kind: 'pr_merged', params: { urls: [url] } }),
        'todo-7'
      );
      expect(ledger.recordStage(fact)).toBe(false);
      ledger.replace('synthetic/stages', [row('head-a')], 1);
      expect(ledger.recordStage(fact)).toBe(true);
      expect(ledger.recordStage({ ...fact, stage: 'qa', verdict: 'inconclusive' })).toBe(true);
      expect(ledger.stageFacts.read(url)).toHaveLength(2);
      ledger.replace('synthetic/stages', [row('head-a')], 2);
      expect(ledger.stageFacts.read(url)).toHaveLength(2);
      ledger.replace('synthetic/stages', [row('head-b')], 3);
      todos.record(
        'todo-7',
        [{ url, head: 'head-a', state: 'OPEN', checks: 'passing', review: 'none' }],
        2
      );
      expect(ledger.stageFacts.read(url)).toEqual([]);
      expect(ledger.recordStage(fact)).toBe(false);
      ledger.replace('synthetic/stages', [row('head-a')], 4);
      expect(ledger.stageFacts.read(url)).toEqual([]);
    } finally {
      db.close();
    }
  });
  test('a todo PR read also invalidates review and QA; missing evidence is refused', () => {
    const { db, ledger, todos } = setup();
    try {
      db.prepare(
        "INSERT INTO neo_todos (id, matter_id, position, title, done_when, state, created_at, updated_at) VALUES ('todo-7', 'ask-7', 1, 'Stages', 'Merged', 'doing', 1, 1)"
      ).run();
      ledger.replace('synthetic/stages', [row('head-a')], 1);
      ledger.recordStage(fact);
      ledger.recordStage({ ...fact, stage: 'qa', verdict: 'fail' });
      todos.record(
        'todo-7',
        [{ url, head: 'head-b', state: 'OPEN', checks: 'passing', review: 'none' }],
        2
      );
      expect(ledger.stageFacts.read(url)).toEqual([]);
      expect(() => ledger.recordStage({ ...fact, head: 'head-b', evidence: [] })).toThrow();
      expect(ledger.recordStage({ ...fact, head: 'head-b', verdict: 'fail' })).toBe(true);
      ledger.replace('synthetic/stages', [row('head-a')], 1);
      expect(ledger.recordStage(fact)).toBe(false);
      expect(ledger.recordStage({ ...fact, head: 'head-b', verdict: 'pass' })).toBe(false);
      expect(ledger.stageFacts.read(url)[0].verdict).toBe('fail');
      ledger.replace('synthetic/stages', [row('head-c')], 2);
      expect(ledger.stageFacts.read(url)).toEqual([]);
      expect(ledger.recordStage({ ...fact, head: 'head-b' })).toBe(false);
      expect(ledger.recordStage({ ...fact, head: 'head-c' })).toBe(false);
      ledger.replace('synthetic/stages', [row('head-c')], 3);
      expect(ledger.recordStage({ ...fact, head: 'head-c' })).toBe(true);
      ledger.dropRepo('synthetic/stages');
      expect(ledger.stageFacts.read(url)).toEqual([]);
      expect(ledger.recordStage({ ...fact, head: 'head-b' })).toBe(false);
    } finally {
      db.close();
    }
  });
  test('dropping a repository clears its stage facts on an enterprise host', () => {
    const { db, ledger } = setup();
    const host = process.env.GH_HOST;
    process.env.GH_HOST = 'ghe.company.test';
    const enterprise = 'https://ghe.company.test/synthetic/stages/pull/7';
    try {
      ledger.replace('synthetic/stages', [row('head-a')], 1);
      expect(ledger.recordStage({ ...fact, url: enterprise })).toBe(true);
      ledger.dropRepo('synthetic/stages');
      expect(ledger.stageFacts.read(enterprise)).toEqual([]);
      expect(ledger.recordStage({ ...fact, url: enterprise })).toBe(false);
    } finally {
      if (host === undefined) delete process.env.GH_HOST;
      else process.env.GH_HOST = host;
      db.close();
    }
  });
});

describe('coding provenance policy', () => {
  test('keeps the provenance brief compact and omits unknown-field guidance when complete', () => {
    const brief = withCodingWorkerProvenance('Todo dispatch: t1/1\nWrite the PR.', {
      model: 'kimi-for-coding',
      effort: 'low',
      harness: 'hyperneo',
    });
    const block = brief.slice(
      brief.indexOf('Worker provenance'),
      brief.indexOf('\n\nWrite the PR.')
    );
    expect(Buffer.byteLength(block)).toBeLessThanOrEqual(270);
    expect(block).toContain('Agent: kimi-for-coding (effort: low) via HyperNeo');
    expect(block).toContain('Repair open PRs only; never rewrite merged ones.');
    expect(block).not.toContain('Missing identity');
  });
  test.each(Object.values(THINKING_LABELS).map((label) => label.toLowerCase()))(
    'accepts the emitted HyperNeo signature with recorded effort %s',
    async (effort) => {
      const { db, provenance } = setup();
      try {
        const body = withCodingWorkerProvenance('Write the PR.', {
          model: 'gpt-6.1-sol',
          effort,
          harness: 'hyperneo',
        });
        expect(body).toContain(`Agent: gpt-6.1-sol (effort: ${effort}) via HyperNeo`);
        expect(await provenance('synthetic/stages', body, reviewer)).toMatchObject({
          qualifies: true,
          preferred: true,
          reason: 'different_model',
        });
        expect(
          await provenance('synthetic/stages', body, {
            ...reviewer,
            model: 'openai/gpt-6.1',
          })
        ).toMatchObject({ qualifies: false, reason: 'same_model' });
      } finally {
        db.close();
      }
    }
  );
  test('requires an exact id and effort for independent review', async () => {
    const { db, provenance } = setup();
    try {
      const body = 'Agent: gpt-6.1-sol (effort: high) via Codex';
      expect(await provenance('synthetic/stages', body, reviewer)).toMatchObject({
        qualifies: true,
        preferred: true,
      });
      expect(
        await provenance('synthetic/stages', body, {
          ...reviewer,
          model: 'openai/gpt-6.1',
        })
      ).toMatchObject({ qualifies: false, reason: 'same_model' });
      for (const line of [
        'Agent: GPT-6 via Codex',
        'Agent: gpt-6.1-sol via Codex',
        'Agent: GPT-6 (effort: high) via Codex',
        'Agent: gpt-6.1-sol (effort: unknown) via Codex',
      ])
        expect((await provenance('synthetic/stages', line, reviewer)).reason).toContain(
          'ask the author'
        );
    } finally {
      db.close();
    }
  });
  test('defaults on without saving, requires different model, prefers different harness, allows human', async () => {
    const { db, provenance } = setup();
    try {
      const body = 'Agent: gpt-6-sol (effort: high) via Harness A';
      expect(await provenance('synthetic/stages', body, reviewer)).toMatchObject({
        qualifies: true,
        preferred: true,
      });
      expect(
        await provenance(
          'synthetic/stages',
          'Author: gpt-6-sol (effort: high) via Harness A',
          reviewer
        )
      ).toMatchObject({ qualifies: true, preferred: true });
      expect(
        await provenance('synthetic/stages', body, { ...reviewer, harness: 'Harness A' })
      ).toMatchObject({ qualifies: true, preferred: false });
      expect(
        await provenance('synthetic/stages', body, { ...reviewer, model: ' GPT-6 ' })
      ).toMatchObject({ qualifies: false });
      expect(
        await provenance('synthetic/stages', body, { kind: 'human', id: 'person' })
      ).toMatchObject({ qualifies: true });
      for (const invalid of [
        '',
        'Author: gpt-6-sol (effort: high) via Harness A\n' + body,
        'Agent: <model> via <harness>',
        body + '\n' + body,
        'Agent: A via B via C',
        '```\n' + body + '\n```',
        'Agent:   via B',
      ]) {
        expect(await provenance('synthetic/stages', invalid, reviewer)).toMatchObject({
          qualifies: false,
        });
      }
      for (const [author, model] of [
        ['gpt-6-sol', 'gpt-6-2026-09'],
        ['gpt-6-sol', 'openai/gpt-6'],
        ['gpt-6-sol', 'gpt 6'],
        ['gpt-6-sol', 'gpt-6.0'],
        ['claude-opus-5-5', 'claude-opus-5-5[1m]'],
        ['claude-fable-5-1', 'claude-fable-5-1'],
        ['claude-opus-5-5', 'claude-opus-5-5'],
        ['gpt-6-sol', 'unidentified-model'],
        ['unidentified-model', 'claude-opus-5-5'],
      ])
        expect(
          await provenance('synthetic/stages', `Agent: ${author} (effort: high) via A`, {
            ...reviewer,
            model,
          })
        ).toMatchObject({ qualifies: false });
      for (const model of [
        'claude-fable-5-1',
        'Claude Fable 5.1',
        'Opus 5.5',
        'claude-opus-5-5[1m]',
      ])
        expect(await provenance('synthetic/stages', body, { ...reviewer, model })).toMatchObject({
          qualifies: true,
        });
      expect(db.prepare('SELECT * FROM neo_pack_preferences').all()).toEqual([]);
      db.prepare(
        "INSERT INTO neo_pack_preferences (pack, scope_kind, scope_key, key, value_json, set_by, set_at) VALUES ('coding', 'repo', 'synthetic/stages', 'provenance', 'false', 'human', 1)"
      ).run();
      expect(await provenance('SYNTHETIC/STAGES', '', reviewer)).toMatchObject({
        qualifies: true,
        reason: 'disabled',
      });
    } finally {
      db.close();
    }
  });
});

describe('provenance preference answers', () => {
  test.each(['button', 'chat'] as const)(
    'a human %s no leaves provenance unanswered and on',
    async (by) => {
      const { db, provenance } = setup();
      try {
        const store = new NeoAskTodoRepository(db);
        const question = store.askQuestion(
          'q',
          'ask-7',
          {
            text: 'Apply these settings?',
            kind: 'yesno',
            options: null,
            multiple: false,
            noLabel: 'Keep current settings',
            yesLabel: 'Apply these settings',
          },
          1
        );
        const values = [
          {
            pack: 'coding',
            scope: { kind: 'repo', key: 'synthetic/stages' },
            key: 'provenance',
            value: true,
          },
          {
            pack: 'coding',
            scope: { kind: 'repo', key: 'synthetic/stages' },
            key: 'mergePolicy',
            value: 'ci_only',
          },
        ];
        db.prepare(
          'INSERT INTO neo_pack_preference_proposals (question_id, request_id, values_json, question_text) VALUES (?, ?, ?, ?)'
        ).run('q', 'request', JSON.stringify(values), question.text);
        expect(store.answerQuestion(question, 'no', by, 2)?.state).toBe('answered');
        expect(db.prepare('SELECT * FROM neo_pack_preferences').all()).toEqual([]);
        expect((await provenance('synthetic/stages', '', reviewer)).qualifies).toBe(false);
      } finally {
        db.close();
      }
    }
  );
});

describe('per-repository stage head observations', () => {
  test('a second repo read supersedes a todo read started during the first repo read', async () => {
    const { db, ledger } = setup();
    const originalNow = Date.now;
    let clock = 100;
    Date.now = () => clock;
    try {
      await reconcileCodingPrLedger(
        ledger,
        ['synthetic/first', 'synthetic/stages'],
        async (repo) => {
          if (repo === 'synthetic/first') {
            ledger.stageFacts.observeHead(url, 'head-a', 150);
            clock = 200;
          }
          return {
            data: {
              rateLimit: { remaining: 4000 },
              repository: {
                nameWithOwner: repo,
                open: {
                  pageInfo: { hasNextPage: false },
                  nodes:
                    repo === 'synthetic/stages'
                      ? [
                          {
                            number: 7,
                            title: 'Stages',
                            headRefName: 'stages',
                            headRefOid: 'head-b',
                            state: 'OPEN',
                            isDraft: false,
                            mergeable: 'MERGEABLE',
                            reviewDecision: null,
                            closedAt: null,
                          },
                        ]
                      : [],
                },
                done: { nodes: [] },
              },
            },
          };
        },
        100
      );
      expect(ledger.recordStage(fact)).toBe(false);
      expect(ledger.recordStage({ ...fact, head: 'head-b' })).toBe(true);
    } finally {
      Date.now = originalNow;
      db.close();
    }
  });
});
