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

const setupUrl = (origin: string, token: string) => {
  const url = new URL('/setup', origin);
  url.hash = token;
  return { accepted: true as const, url: url.href };
};

function buildSetupLink(link: BoundSetupLink | null, window: string | null) {
  if (!window) return { value: true };
  if (link?.window !== window)
    return {
      reason: {
        accepted: false as const,
        reason: 'Restart the daemon, then run hyperneo open again.',
      },
    };
  return { reason: setupUrl(link.origin, link.token) };
}

function admitLaterLink(generation: string | null, origin: string | null) {
  if (!generation)
    return {
      reason: {
        accepted: false as const,
        reason: 'Terminal approval is off. Approve this browser from a paired device.',
      },
    };
  if (!origin)
    return {
      reason: {
        accepted: false as const,
        reason: 'Restart the daemon, then run hyperneo open again.',
      },
    };
  return { value: { generation, origin } };
}

export interface LaterLinkSource {
  readonly generation: () => Promise<string | null>;
  readonly mint: (generation: string) => string;
  readonly origin: () => string | null;
}

export function createSetupLinkOperation(
  currentLink: () => BoundSetupLink | null,
  readWindow: () => Promise<string | null>,
  later: LaterLinkSource
) {
  const read = (superpipe({})('device.setup.link') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(admitSetupLink, 'caller', 'result:setupLink')
    .pipe(readWindow, 'setupLink', 'window')
    .pipe(currentLink, 'window', 'link')
    .pipe(buildSetupLink, ['link', 'window'], 'result:setupLink')
    .pipe(later.generation, 'setupLink', 'generation')
    .pipe(later.origin, 'generation', 'origin')
    .pipe(admitLaterLink, ['generation', 'origin'], 'result:setupLink')
    .pipe(
      (laterLink: { generation: string; origin: string }) =>
        setupUrl(laterLink.origin, later.mint(laterLink.generation)),
      'setupLink',
      'setupLink'
    )
    .endAsync('setupLink') as (
    _input: unknown,
    caller: OperationCaller
  ) => Promise<SetupLinkResult>;
  return defineOperation({
    name: 'device.setup.link',
    description:
      'Read a browser setup link through the local session socket: the owner link in the first-device window, a 60-second device link after.',
    inputSchema: z.strictObject({}),
    resultSchema: SetupLinkResult,
    policy: { safetyClass: 'human_only' },
    execute: read,
  });
}
