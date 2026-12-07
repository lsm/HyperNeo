import { z } from 'zod';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import { renameDeviceWrite } from '../../storage/repositories/pairing-request-repository.ts';
import type { Database } from '../../storage/sqlite-compat.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';

export function createDeviceRenameOperation(db: () => Database) {
  const execute = (input: { name: string }, caller: OperationCaller) =>
    gatewayFor(db()).run(renameDeviceWrite, {
      name: input.name,
      source: caller.source,
      principal: caller.principal,
      device: caller.device,
    });
  return defineOperation({
    name: 'device.rename',
    description: 'Rename the current paired human device from that device.',
    policy: { safetyClass: 'human_only' },
    inputSchema: z.object({ name: z.string().trim().min(1).max(80) }).strict(),
    resultSchema: z.union([
      z.object({ ok: z.literal(true) }),
      z.object({ ok: z.literal(false), reason: z.string() }),
    ]),
    execute,
  });
}
