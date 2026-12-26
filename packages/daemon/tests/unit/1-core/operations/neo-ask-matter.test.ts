import { describe, expect, test } from 'bun:test';
import {
  createNeoMatterRecordOperations,
  neoMatterKeyRefusal,
} from '../../../../src/lib/neo/matter-record-operations.ts';
import {
  codingMatterKey,
  createCodingMatterKey,
} from '../../../../src/lib/neo/packs/coding/ask-prs.ts';
import type { OperationCaller } from '../../../../src/lib/operations/registry.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTodoCheckPacks, existingTodoTarget } from '../../helpers/todo-check-packs.ts';

type Receipt = { ok: true; proposal: { questionId: string } } | { ok: false; reason: string };

const as = (sessionId: string): OperationCaller => ({ source: 'mcp', sessionId, role: 'neo' });
const pull = 'https://github.com/synthetic/proof/pull/7';

function setup() {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const store = new NeoAskTodoRepository(db);
  const unused = async () => ({ ok: false as const, reason: 'unused' });
  const ops = Object.fromEntries(
    createNeoMatterRecordOperations(
      store,
      new NeoTodoSessionRepository(db),
      {
        readWorkerStatus: async () => null,
        resolveTarget: existingTodoTarget,
        advance: async () => {},
        recompute: async (todo) => todo,
        proceed: unused,
        retry: unused,
        stop: async () => null,
      },
      () => null,
      () => true,
      () => [],
      () =>
        createTodoCheckPacks(db).map((pack) =>
          pack.id === 'coding' ? { ...pack, matterKey: () => codingMatterKey } : pack
        ),
      undefined,
      { gateway: gatewayFor(db), changed: () => {} }
    ).map((op) => [op.name, op])
  );
  const call = async (name: string, input: unknown, caller = as('neo-a')) =>
    (await ops[name].execute(ops[name].inputSchema.parse(input), caller)) as Receipt;
  const open = (title: string, request: string, caller?: OperationCaller) =>
    call('neo.matter.propose', { title, sourcePlan: null, goal: false, request }, caller);
  return { db, store, call, open };
}

describe('codingMatterKey', () => {
  test('one pull request or issue is the key, however the ask writes it', () => {
    const key = 'synthetic/proof#7';
    expect(codingMatterKey({ title: 'Review', request: `Please review ${pull}` })).toBe(key);
    expect(codingMatterKey({ title: 'Check Synthetic/Proof#7', request: 'Look at it' })).toBe(key);
    expect(
      codingMatterKey({
        title: 'Review synthetic/proof#7',
        request: `It is ${pull} again`,
      })
    ).toBe(key);
    expect(
      codingMatterKey({
        title: 'Triage',
        request: 'See https://github.com/synthetic/proof/issues/9',
      })
    ).toBe('synthetic/proof#9');
  });

  test('an ask that names no reference, or several, has no key', () => {
    expect(codingMatterKey({ title: 'Tidy the notes', request: 'Step #7 is stale' })).toBeNull();
    expect(
      codingMatterKey({
        title: 'Compare',
        request: `${pull} against synthetic/proof#8`,
      })
    ).toBeNull();
  });

  test('a short form names the pull request in the ask’s own repository', () => {
    const repos = ['synthetic/proof'];
    for (const request of ['Review proof#7', 'Merge Proof#7 now', 'Merge #7', 'Look at PR #7'])
      expect(codingMatterKey({ title: 'Handle it', request }, repos)).toBe('synthetic/proof#7');
    expect(codingMatterKey({ title: 'Review proof#7', request: `It is ${pull}` }, repos)).toBe(
      'synthetic/proof#7'
    );
  });

  test('a short form with leading zeros is the same pull request as the full form', () => {
    const repos = ['synthetic/proof'];
    for (const request of ['Review proof#007', 'Merge #007', 'Look at PR #007'])
      expect(codingMatterKey({ title: 'Handle it', request }, repos)).toBe('synthetic/proof#7');
    expect(
      codingMatterKey({ title: 'Review synthetic/proof#7', request: 'Merge PR #007' }, repos)
    ).toBe('synthetic/proof#7');
  });

  test('a short form that fits no project repository, or more than one, has no key', () => {
    const ask = (request: string) => ({ title: 'Handle it', request });
    expect(codingMatterKey(ask('Merge #7'), [])).toBeNull();
    expect(codingMatterKey(ask('Merge #7'), ['synthetic/proof', 'synthetic/other'])).toBeNull();
    expect(codingMatterKey(ask('Review other#7'), ['synthetic/proof'])).toBeNull();
    expect(codingMatterKey(ask('Review proof#7'), ['synthetic/proof', 'mirror/proof'])).toBeNull();
    expect(codingMatterKey(ask(`Merge #8 after ${pull}`), ['synthetic/proof'])).toBeNull();
  });
});

describe('neoMatterKeyRefusal', () => {
  const packs = [
    {},
    { matterKey: () => (ask: { title: string }) => ask.title.split(' ')[0] || null },
  ];
  const stored = (id: string, title: string, createdAt: number) => ({
    id,
    title,
    sourcePlan: null,
    request: 'Synthetic request',
    projectId: null,
    createdAt,
  });

  test('resolves shorthand separately per project and refreshes on the next comparison', () => {
    const reads: string[] = [];
    const repos = new Map([['one', ['synthetic/proof']]]);
    const policy = {
      matterKey: () =>
        createCodingMatterKey((id) => {
          reads.push(id);
          return repos.get(id) ?? [];
        }),
    };
    const draft = { title: 'Review #7', request: 'Check', projectId: 'one' };
    const open = ['two', 'two', 'one'].map((projectId, i) => ({
      ...stored('item-' + i, 'Merge #7', i),
      projectId,
    }));
    expect(neoMatterKeyRefusal(draft, open, [policy])).toContain('(item-2)');
    expect(reads).toEqual(['one', 'two']);
    repos.set('two', ['synthetic/proof']);
    expect(neoMatterKeyRefusal(draft, open, [policy])).toContain('(item-0)');
  });
  test('names the oldest open ask with the same key and its id', () => {
    const open = [stored('late', 'alpha again', 3), stored('first', 'alpha one', 1)];
    const reason = neoMatterKeyRefusal(
      { title: 'alpha two', request: 'More', projectId: null },
      open,
      packs
    );
    expect(reason).toStartWith('ask_open: "alpha one" (first) is already open for alpha.');
    expect(reason).not.toContain('late');
  });

  test('a different key, or no pack with a key, refuses nothing', () => {
    const open = [stored('first', 'alpha one', 1)];
    expect(
      neoMatterKeyRefusal({ title: 'beta one', request: 'More', projectId: null }, open, packs)
    ).toBeNull();
    expect(
      neoMatterKeyRefusal({ title: 'alpha two', request: 'More', projectId: null }, open, [{}])
    ).toBeNull();
    expect(
      neoMatterKeyRefusal({ title: 'alpha two', request: 'More', projectId: null }, [], packs)
    ).toBeNull();
  });
});

describe('neo.matter.propose', () => {
  test('a second ask for the same pull request is refused with the first one’s id', async () => {
    const { open, store } = setup();
    const first = await open('Review the fix', `Review ${pull} and merge it`);
    if (!first.ok) throw new Error(first.reason);
    const second = await open('Deploy the fix', 'Deploy synthetic/proof#7 once it is merged');
    expect(second).toEqual({
      ok: false,
      reason: `ask_open: "Review the fix" (${first.proposal.questionId}) is already open for synthetic/proof#7. Wait for the proposal button or replace that card.`,
    });
    expect(store.standaloneQuestions().map((question) => question.id)).toEqual([
      first.proposal.questionId,
    ]);
    expect(store.listOpenMatters()).toEqual([]);
  });

  test('two asks for the same pull request opened at once leave one open ask', async () => {
    const { call, store } = setup();
    const both = await Promise.all(
      ['Review the fix', 'Deploy the fix'].map((title) =>
        call('neo.matter.propose', {
          title,
          sourcePlan: null,
          goal: false,
          request: `Handle ${pull}`,
        })
      )
    );
    const [opened] = store.standaloneQuestions();
    expect(store.standaloneQuestions()).toHaveLength(1);
    expect(store.listOpenMatters()).toEqual([]);
    expect(both.map((result) => result.ok).sort()).toEqual([false, true]);
    expect(both.find((result) => !result.ok)).toEqual({
      ok: false,
      reason: expect.stringContaining(`(${opened.id}) is already open for synthetic/proof#7`),
    });
  });

  test('a retry with the same title still returns the same ask', async () => {
    const { open } = setup();
    const first = await open('Review the fix', `Review ${pull}`);
    const retry = await open('Review the fix', `Review ${pull}`);
    if (!first.ok || !retry.ok) throw new Error('refused');
    expect(retry.proposal.questionId).toBe(first.proposal.questionId);
  });

  test('another pull request, an ask that names none, and another session all open', async () => {
    const { open, store } = setup();
    expect((await open('Review the fix', `Review ${pull}`)).ok).toBe(true);
    expect((await open('Review the next', 'Review synthetic/proof#8')).ok).toBe(true);
    expect((await open('Tidy the notes', 'No reference here')).ok).toBe(true);
    expect((await open('Their review', `Review ${pull}`, as('neo-b'))).ok).toBe(true);
    expect(store.standaloneQuestions()).toHaveLength(4);
  });

  test('the pull request can be asked about again once the first ask is settled', async () => {
    const { call, open, store } = setup();
    const first = await open('Review the fix', `Review ${pull}`);
    if (!first.ok) throw new Error(first.reason);
    expect((await open('Deploy the fix', `Deploy ${pull}`)).ok).toBe(false);
    const card = store.getQuestion(first.proposal.questionId)!;
    store.answerQuestion(card, 'yes', 'button', 2);
    const settled = await call('neo.matter.settle', {
      matterId: store.matterProposals.getMatterProposal(card.id)!.matterId,
      status: 'dropped',
      outcome: 'Not needed',
    });
    expect(settled.ok).toBe(true);
    const again = await open('Deploy the fix', `Deploy ${pull}`);
    if (!again.ok) throw new Error(again.reason);
    expect(again.proposal.questionId).not.toBe(first.proposal.questionId);
  });
});
