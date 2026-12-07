import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { fromDoor } from './pairing-operations.ts';
import type { SetupLink } from './setup-token.ts';

const SetupLinkResult = z.discriminatedUnion('accepted', [
  z.object({ accepted: z.literal(true), url: z.string() }),
  z.object({ accepted: z.literal(false), reason: z.string() }),
]);
type SetupLinkResult = z.infer<typeof SetupLinkResult>;
type BoundSetupLink = SetupLink & { origin: string };

function admitSetupLink(caller: OperationCaller) {
  return fromDoor(caller) &&
    caller.device?.kind === 'human' &&
    caller.device.deviceId.startsWith('local-rpc:')
    ? { value: true }
    : { reason: { accepted: false as const, reason: 'Local daemon credential required.' } };
}

function buildSetupLink(link: BoundSetupLink | null, window: string | null) {
  if (!window) return { accepted: false as const, reason: 'This HyperNeo already has an owner.' };
  if (link?.window !== window)
    return {
      accepted: false as const,
      reason: 'Restart the daemon, then run hyperneo open again.',
    };
  const url = new URL('/setup', link.origin);
  url.hash = link.token;
  return { accepted: true as const, url: url.href };
}

export function createSetupLinkOperation(
  currentLink: () => BoundSetupLink | null,
  readWindow: () => Promise<string | null>
) {
  const read = (superpipe({})('device.setup.link') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(admitSetupLink, 'caller', 'result:setupLink')
    .pipe(readWindow, 'setupLink', 'window')
    .pipe(currentLink, 'window', 'link')
    .pipe(buildSetupLink, ['link', 'window'], 'linkResult')
    .endAsync('linkResult') as (
    _input: unknown,
    caller: OperationCaller
  ) => Promise<SetupLinkResult>;
  return defineOperation({
    name: 'device.setup.link',
    description: 'Read the first-device browser setup link through the local session socket.',
    inputSchema: z.strictObject({}),
    resultSchema: SetupLinkResult,
    policy: { safetyClass: 'human_only' },
    execute: read,
  });
}
