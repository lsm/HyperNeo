import { hostname } from 'node:os';
import { NEO_PAIRED_DAEMON } from '@hyperneo/prompts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { renderRemoteAddressExample } from '../mailbox/address.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import type { RemoteDaemonRegistry } from './registry.ts';

export const AttachDaemonInputSchema = z.object({
  daemonId: z
    .string()
    .min(1)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/, 'Daemon id must be alphanumeric with . _ -'),
  url: z
    .string()
    .min(1)
    .refine(
      (url) => url.startsWith('ws://') || url.startsWith('wss://'),
      'URL must be a ws:// or wss:// MessageHub endpoint'
    )
    .meta({ examples: ['wss://example.com/ws'] }),
  code: z.string().trim().min(1).max(40).optional(),
  edit: z
    .object({ displayName: z.string().trim().min(1).max(80) })
    .strict()
    .optional(),
});

export const AttachDaemonResultSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('attached'),
    daemonId: z.string(),
    url: z.string(),
    addressExample: z.string(),
    guidance: z.string().optional(),
  }),
  z.object({ kind: z.literal('rejected'), reason: z.string() }),
]);

type AttachInput = z.infer<typeof AttachDaemonInputSchema>;
type AttachResult = z.infer<typeof AttachDaemonResultSchema>;
type Pairing = { credential: string; peerDaemonId?: string };

export function requireRpcAttachCaller(
  input: AttachInput,
  caller: OperationCaller
): { value: AttachInput } | { reason: AttachResult } {
  return caller.source === 'rpc'
    ? { value: input }
    : {
        reason: {
          kind: 'rejected',
          reason:
            'Attaching a remote daemon is restricted to the RPC door; an agent can address a daemon that is already attached but cannot add one.',
        },
      };
}

export type RedeemCode = (url: string, code: string) => Promise<Pairing | { reason: string }>;

export const redeemRemotePairingCode: RedeemCode = async (url, code) => {
  const endpoint = new URL('/pair', url.replace(/^ws/, 'http'));
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, name: `HyperNeo on ${hostname()}` }),
  }).catch((error: unknown) => ({ error }));
  if ('error' in response)
    return { reason: `could not reach ${endpoint.origin}: ${String(response.error)}` };
  const body = (await response.json().catch(() => ({}))) as {
    credential?: unknown;
    kind?: unknown;
    daemonId?: unknown;
    error?: unknown;
  };
  const peer = z.uuid().safeParse(body.daemonId);
  return response.ok && typeof body.credential === 'string'
    ? {
        credential: body.credential,
        ...(body.kind === 'daemon' && peer.success ? { peerDaemonId: peer.data } : {}),
      }
    : { reason: `pairing refused (${response.status} ${String(body.error ?? 'no reason')})` };
};

export async function pairRemoteDaemon(
  input: AttachInput,
  redeem: RedeemCode
): Promise<{ value: AttachInput & Partial<Pairing> } | { reason: AttachResult }> {
  if (input.edit && (input.code || !URL.canParse(input.url))) {
    return {
      reason: {
        kind: 'rejected',
        reason: 'Editing requires a valid endpoint and no pairing code.',
      },
    };
  }
  if (!input.code) return { value: input };
  const paired = await redeem(input.url, input.code);
  return 'credential' in paired
    ? { value: { ...input, ...paired } }
    : { reason: { kind: 'rejected', reason: `${input.daemonId}: ${paired.reason}` } };
}

export async function attachRemoteDaemon(
  input: AttachInput & Partial<Pairing>,
  registry: RemoteDaemonRegistry
): Promise<AttachResult> {
  if (input.edit) {
    if (!(await registry.edit(input.daemonId, input.url, input.edit.displayName))) {
      return {
        kind: 'rejected',
        reason: 'Attach the current endpoint with a pairing code before editing.',
      };
    }
  } else {
    await registry.attach(input.daemonId, input.url, input.credential, input.peerDaemonId);
  }
  return {
    kind: 'attached',
    daemonId: input.daemonId,
    url: input.url,
    addressExample: renderRemoteAddressExample(input.daemonId),
    ...(input.credential ? { guidance: NEO_PAIRED_DAEMON } : {}),
  };
}

const runAttachDaemon = (superpipe({})('daemon.attach') as PipelineAPI)
  .input(['input', 'caller', 'registry', 'redeem'])
  .pipe(requireRpcAttachCaller, ['input', 'caller'], 'result:outcome')
  .pipe(pairRemoteDaemon, ['outcome', 'redeem'], 'result:outcome')
  .pipe(attachRemoteDaemon, ['outcome', 'registry'], 'outcome')
  .endAsync('outcome') as (
  input: AttachInput,
  caller: OperationCaller,
  registry: RemoteDaemonRegistry,
  redeem: RedeemCode
) => Promise<AttachResult>;

export function createAttachDaemonOperation(
  registry: RemoteDaemonRegistry,
  redeem: RedeemCode = redeemRemotePairingCode
) {
  return defineOperation({
    name: 'daemon.attach',
    policy: { safetyClass: 'human_only' },
    description:
      'Attach a remote HyperNeo daemon by MessageHub websocket URL so its sessions become addressable as "daemon:<daemonId>::session:<sessionId>". Only a caller on the RPC door can attach a daemon; agent callers are rejected. With `edit`, update an existing paired daemon’s display name and URL using its saved pairing. Otherwise an attachment with the same id is replaced. With `code`, pair with the remote daemon and use its credential on every connection. The credential is stored apart from settings and never returned. No connection is opened until first use.',
    inputSchema: AttachDaemonInputSchema,
    resultSchema: AttachDaemonResultSchema,
    execute: (input, caller) => runAttachDaemon(input, caller, registry, redeem),
  });
}
