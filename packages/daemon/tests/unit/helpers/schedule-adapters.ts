import type { WorkAdapter } from '../../../src/lib/drivers/types';

export const scheduleAdapters = () =>
  ['hyperneo', 'codex-desktop'].map(
    (id) => ({ id, capabilities: ['send'], send: async () => {} }) as unknown as WorkAdapter
  );
