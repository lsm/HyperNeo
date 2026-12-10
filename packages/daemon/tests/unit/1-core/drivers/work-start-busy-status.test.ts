import { describe, expect, test } from 'bun:test';
import type { WorkAdapter, WorkSummary } from '../../../../src/lib/drivers/types.ts';
import { createWorkVerbOperations } from '../../../../src/lib/drivers/work-operations.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry.ts';

const place = { machine: 'synthetic', folder: '/synthetic/repo', name: 'repo' };
const neo: OperationCaller = { source: 'internal', role: 'neo', sessionId: 'synthetic-neo' };
type Reading = WorkSummary['status'] | 'busy' | 'missing';

function fixture(readings: Reading[], listed: Reading, assignedAdapter: string) {
  const sent: string[] = [];
  const started: string[] = [];
  const queued: string[] = [];
  const summary = (adapter: string, status: WorkSummary['status']): WorkSummary => ({
    ref: { adapter, id: 'assigned' },
    title: 'assigned',
    place,
    status,
    lastActivityAt: 1,
  });
  const adapter = (id: string): WorkAdapter => ({
    id,
    capabilities: ['find', 'start', 'send', 'status'],
    find: () =>
      listed === 'missing' || listed === 'busy' || id !== assignedAdapter
        ? []
        : [
            {
              place,
              lastActivityAt: 1,
              openCount: 1,
              archivedCount: 0,
              adapters: [id],
              work: [summary(id, listed)],
            },
          ],
    status: async () => {
      const reading = readings.length > 1 ? readings.shift()! : readings[0];
      if (reading === 'busy')
        return { ok: false, reason: 'busy', detail: 'The worker state is unconfirmed.' };
      if (reading === 'missing') return { ok: false, reason: 'not_found', detail: 'Missing.' };
      return { ok: true, value: summary(id, reading) };
    },
    start: async () => {
      started.push(id);
      return { ok: true, value: { ...summary(id, 'running'), ref: { adapter: id, id: 'fresh' } } };
    },
    send: async (ref) => {
      sent.push(ref.id);
      return { ok: true, value: { delivered: true } };
    },
  });
  const registry = createOperationRegistry(
    createWorkVerbOperations({
      adapters: () => [adapter('codex-desktop'), adapter('claude-desktop')],
      remote: { list: () => [], invoke: async () => ({}) },
      daemonName: 'synthetic',
      roleContext: async () => ({
        roles: [
          { role: 'do', adapter: assignedAdapter, id: 'assigned', model: null, effort: null },
        ],
        preparations: [{ id: 'assigned', preparation: null }],
        shares: {},
        perRoundFields: [],
      }),
      todoWorker: {
        on: () => false,
        wait: async (_todoId, ref, message) => {
          queued.push(`${ref.adapter}:${ref.id}:${message.split('\n')[0]}`);
          return 'message';
        },
      },
    })
  );
  const start = () =>
    invokeOperation(
      registry,
      'work.start',
      {
        adapter: 'codex-desktop',
        place,
        title: 'repo',
        message: 'Next step.',
        todoId: 'synthetic-todo',
      },
      neo
    );
  return { start, sent, started, queued };
}

describe('work.start behind an assigned worker whose status refuses busy', () => {
  test.each([
    ['same adapter, missing from the listing', 'codex-desktop', 'missing', ['busy']],
    ['same adapter, listed as needs_you', 'codex-desktop', 'needs_you', ['busy']],
    ['same adapter, listed idle then busy at send', 'codex-desktop', 'done', ['done', 'busy']],
    ['another adapter, missing from the listing', 'claude-desktop', 'missing', ['busy']],
    ['another adapter, listed as needs_you', 'claude-desktop', 'needs_you', ['busy']],
  ] as const)('%s: queues the input for that worker', async (_name, owner, listed, readings) => {
    const h = fixture([...readings], listed, owner);
    const reply = await h.start();
    expect(reply).toMatchObject({
      kind: 'completed',
      value: { ok: false, reason: 'worker_busy', notSent: true },
    });
    expect(h.queued).toEqual([`${owner}:assigned:Next step.`]);
    expect(h.sent).toEqual([]);
    expect(h.started).toEqual([]);
  });

  test('a worker that is gone still gets a fresh start', async () => {
    const h = fixture(['missing'], 'missing', 'codex-desktop');
    const reply = await h.start();
    expect(reply).toMatchObject({ kind: 'completed', value: { ok: true } });
    expect(h.queued).toEqual([]);
    expect(h.started).toEqual(['codex-desktop']);
  });
});
