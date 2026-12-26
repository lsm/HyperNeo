import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { Database } from '../../storage/database.ts';
import { pairingStateReads } from '../../storage/repositories/pairing-state-read.ts';
import { isLocalUser } from '../operations/caller.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';

const Position = z
  .object({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    accuracyMeters: z.number().finite().nonnegative(),
    timestampMs: z.number().int().positive(),
  })
  .strict();
const Input = z.object({ position: Position.nullable() }).strict();
const Result = z.union([
  z.object({ accepted: z.literal(true) }),
  z.object({ accepted: z.literal(false), reason: z.enum(['not_paired', 'stale']) }),
]);
type Fix = z.infer<typeof Position>;
type Gateway = Database['gateway'];
type Entry = {
  position: Fix | null;
  timestampMs: number;
  receivedAt: number;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
};
const devices = new WeakMap<Gateway, Map<string, Entry>>();
const lifetime = 5 * 60_000;
const clockSkew = 60_000;

function share(
  gateway: Gateway,
  id: string,
  { position }: z.infer<typeof Input>
): z.infer<typeof Result> {
  const current = devices.get(gateway) ?? new Map<string, Entry>();
  const previous = current.get(id);
  const now = Date.now();
  if (
    position &&
    (position.timestampMs > now + clockSkew ||
      position.timestampMs <= now - lifetime ||
      position.timestampMs <= (previous?.timestampMs ?? 0))
  )
    return { accepted: false, reason: 'stale' };
  clearTimeout(previous?.timer);
  const timestampMs =
    position?.timestampMs ??
    (previous ? previous.timestampMs + Math.max(0, now - previous.receivedAt) : now - clockSkew);
  const expiresAt = position ? Math.min(now, timestampMs) + lifetime : now + lifetime + clockSkew;
  const timer = setTimeout(() => current.delete(id), expiresAt - now);
  timer.unref();
  current.set(id, { position, timestampMs, receivedAt: now, expiresAt, timer });
  devices.set(gateway, current);
  return { accepted: true };
}

export function createDeviceLocationOperation(db: Pick<Database, 'gateway'>) {
  const refused = { reason: { accepted: false, reason: 'not_paired' } } as const;
  const update = (superpipe({})('device.location.set') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (caller: OperationCaller) => {
        const device = caller.device;
        return isLocalUser(caller) &&
          device?.kind === 'human' &&
          !device.deviceId.startsWith('local-rpc:')
          ? { value: device.deviceId }
          : refused;
      },
      'caller',
      'result:update'
    )
    .pipe(
      async (id: string) =>
        (await db.gateway.call(pairingStateReads, 'isActiveDevice', id)) ? { value: id } : refused,
      'update',
      'result:update'
    )
    .pipe(
      (id: string, input: z.infer<typeof Input>) => share(db.gateway, id, input),
      ['update', 'input'],
      'update'
    )
    .endAsync('update') as (
    input: z.infer<typeof Input>,
    caller: OperationCaller
  ) => Promise<z.infer<typeof Result>>;
  return defineOperation({
    name: 'device.location.set',
    description: 'Replace this paired human device’s current location or clear it with null.',
    policy: { safetyClass: 'human_only' },
    inputSchema: Input,
    resultSchema: Result,
    execute: (input, caller) => update(input, caller),
  });
}

export async function currentLocation(gateway: Gateway): Promise<string | null> {
  const current = devices.get(gateway);
  if (!current?.size) return null;
  const newest = [...current].sort(([, a], [, b]) => b.timestampMs - a.timestampMs);
  for (const [id, entry] of newest) {
    if (!entry.position) continue;
    const active = await gateway.call(pairingStateReads, 'isActiveDevice', id);
    if (current.get(id) !== entry) continue;
    const { latitude, longitude, accuracyMeters, timestampMs } = entry.position;
    if (!active || entry.expiresAt <= Date.now()) {
      clearTimeout(entry.timer);
      current.delete(id);
      continue;
    }
    return `Private location for this human turn only: latitude ${latitude}, longitude ${longitude}, accuracy ${accuracyMeters} m, captured ${new Date(timestampMs).toISOString()}. Respect accuracy. Never save or quote coordinates or pass location to workers, peers or logs.`;
  }
  return null;
}
