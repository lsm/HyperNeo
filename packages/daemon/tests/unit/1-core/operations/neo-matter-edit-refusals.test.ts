import { describe, expect, test } from 'bun:test';
import type { WorkRef } from '../../../../src/lib/drivers/types.ts';
import { createNeoMatterRecordOperations } from '../../../../src/lib/neo/matter-record-operations.ts';
import type { OperationCaller } from '../../../../src/lib/operations/registry.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const owner: OperationCaller = { source: 'mcp', sessionId: 'neo-a', role: 'neo' };
const otherNeo: OperationCaller = { source: 'mcp', sessionId: 'neo-b', role: 'neo' };
const worker: OperationCaller = { source: 'mcp', sessionId: 'worker', role: 'neo' };
const app = { source: 'rpc', sessionId: 'neo-a' } as OperationCaller;

const edits = [
  { name: 'neo.matter.outcome', input: { outcome: 'Agreed' }, change: 'discussion outcome' },
  { name: 'neo.matter.topic', input: { topic: 'Mail' }, change: 'topic edit' },
  { name: 'neo.matter.doneWhen', input: { doneWhen: 'Sent' }, change: 'goal edit' },
];

function setup({ focused = true } = {}) {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const store = new NeoAskTodoRepository(db);
  store.openMatter({
    id: 'ask',
    projectId: null,
    sessionId: 'neo-a',
    originMessageId: null,
    title: 'Discussion',
    request: 'Choose a direction',
    createdAt: 1,
  });
  if (focused)
    store.focusMatter(
      'ask',
      {
        adapter: 'hyperneo',
        id: 'discussion',
        name: null,
        label: 'Discussion',
        provider: 'Anthropic',
        link: '/session/discussion',
      },
      2
    );
  const unused = async () => ({ ok: false as const, reason: 'unused' });
  const ops = createNeoMatterRecordOperations(
    store,
    new NeoTodoSessionRepository(db),
    {
      resolveTarget: async (ref: WorkRef) => ({ value: ref }),
      desktopAppName: async () => null,
      advance: async () => {},
      proceed: unused,
      retry: unused,
      stop: async () => null,
    } as unknown as Parameters<typeof createNeoMatterRecordOperations>[2],
    () => null,
    (sessionId) => sessionId.startsWith('neo-'),
    () => [],
    () => [],
    undefined,
    { gateway: gatewayFor(db), changed: () => {}, language: () => undefined }
  );
  const call = async (name: string, input: object, caller = owner, matterId = 'ask') => {
    const op = ops.find((entry) => entry.name === name)!;
    return op.execute(op.inputSchema.parse({ matterId, ...input }), caller);
  };
  return { store, call };
}

const refused = (reason: string) => ({ ok: false, reason });

describe.each(edits)('$name refusals', ({ name, input, change }) => {
  test('accepts the owning Neo', async () => {
    expect(await setup().call(name, input)).toMatchObject({ ok: true });
  });

  test('refuses a caller that is not a Neo session', async () => {
    expect(await setup().call(name, input, worker)).toEqual(
      refused('no_session: only a Neo session opens an ask.')
    );
  });

  test('checks the caller before the matter', async () => {
    expect(await setup().call(name, input, worker, 'missing')).toEqual(
      refused('no_session: only a Neo session opens an ask.')
    );
  });

  test('refuses a missing matter', async () => {
    expect(await setup().call(name, input, owner, 'missing')).toEqual(
      refused('not_found: no such ask.')
    );
  });

  test('refuses a settled matter before checking who owns it', async () => {
    const f = setup();
    f.store.settleMatter(f.store.getMatter('ask')!, 'done', 'Finished', 3);
    expect(await f.call(name, input, otherNeo)).toEqual(refused('ask_settled: this ask is done.'));
  });

  test('refuses another Neo', async () => {
    expect(await setup().call(name, input, otherNeo)).toEqual(
      refused('not_owned: this ask belongs to another session.')
    );
  });

  test('says which change to retry when the write loses its matter', async () => {
    const f = setup();
    f.store.saveFocusedOutcome = async () => null;
    f.store.editMatter = async () => null;
    expect(await f.call(name, input)).toEqual(refused(`ask_changed: retry the ${change}.`));
  });
});

describe('only the outcome edit', () => {
  test('refuses the app, which the other edits accept', async () => {
    const [outcome, ...others] = edits;
    expect(await setup().call(outcome.name, outcome.input, app)).toEqual(
      refused('neo_required: the owning Neo records the discussion outcome.')
    );
    for (const { name, input } of others)
      expect(await setup().call(name, input, app)).toMatchObject({ ok: true });
  });

  test('needs a focused discussion', async () => {
    const [outcome, ...others] = edits;
    expect(await setup({ focused: false }).call(outcome.name, outcome.input)).toEqual(
      refused('not_focused: this ask has no focused discussion session.')
    );
    for (const { name, input } of others)
      expect(await setup({ focused: false }).call(name, input)).toMatchObject({ ok: true });
  });
});
