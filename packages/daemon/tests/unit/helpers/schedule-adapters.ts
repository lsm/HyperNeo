import { z } from 'zod';
import { createOperationRegistry, defineOperation } from '../../../src/lib/operations/registry';

export const scheduleAdapters = () =>
  createOperationRegistry([
    defineOperation({
      name: 'work.adapters',
      description: 'Adapters for schedule tests.',
      inputSchema: z.object({ daemon: z.string().optional() }),
      resultSchema: z.any(),
      policy: { safetyClass: 'read' },
      execute: async ({ daemon }) => ({
        ok: true,
        value: (daemon ? ['hyperneo'] : ['hyperneo', 'codex-desktop']).map((id) => ({
          id,
          capabilities: ['send'],
        })),
      }),
    }),
  ]);
