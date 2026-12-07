import { expect, mock, test } from 'bun:test';
import { z } from 'zod';
import type { MessageHub } from '@hyperneo/shared';
import {
  WorkRefSchema,
  WorkSummarySchema,
  type WorkSummary,
} from '../../../../src/lib/drivers/types.ts';
import { createNeoService } from '../../helpers/neo-service.ts';
import {
  createOperationRegistry,
  defineOperation,
} from '../../../../src/lib/operations/registry.ts';
import {
  InternalEventBus,
  type DaemonInternalEventMap,
} from '../../../../src/lib/internal-event-bus.ts';
import type { SessionManager } from '../../../../src/lib/session/session-manager.ts';
import { createTestDb } from '../../../helpers/database.ts';

const cases = [
  {
    remoteControl: 'on',
    link: 'claude://local/synthetic-worker',
    remoteLink: 'https://claude.ai/code/session_Synthetic',
  },
  { remoteControl: 'connecting', remoteLink: 'https://claude.ai/code/session_Retained' },
  { remoteControl: 'off', link: 'claude://local/synthetic-worker' },
] satisfies Partial<WorkSummary>[];

test.each(cases)('$remoteControl Desktop question source carries no link', async (status) => {
  const db = await createTestDb();
  const ref = { adapter: 'claude-desktop', id: 'synthetic-worker' };
  const summary: WorkSummary = {
    ref,
    title: 'Review worker',
    place: { machine: 'local', name: 'Synthetic' },
    status: 'stopped',
    lastActivityAt: 1,
    ...status,
  };
  const registry = createOperationRegistry([
    defineOperation({
      name: 'work.status',
      description: 'Synthetic status',
      inputSchema: z.object({ ref: WorkRefSchema }),
      resultSchema: z.object({ ok: z.literal(true), value: WorkSummarySchema }),
      policy: { safetyClass: 'read' },
      execute: async () => ({ ok: true as const, value: summary }),
    }),
  ]);
  const service = createNeoService(
    db,
    { getOperationRegistry: () => registry } as unknown as SessionManager,
    { event: mock(() => {}) } as unknown as MessageHub,
    new InternalEventBus<DaemonInternalEventMap>()
  );
  try {
    expect(await service.readQuestionSource(ref)).toMatchObject({
      ...ref,
      name: 'Review worker',
      provider: 'Claude',
      link: null,
      remoteControl: status.remoteControl,
    });
  } finally {
    await service.dispose();
    db.close();
  }
});
