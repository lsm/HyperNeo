import { REMOTE_CONTROL_STATES } from '@hyperneo/shared/types/remote-control';
import { z } from 'zod';

const RemoteControlStateSchema = z.enum(REMOTE_CONTROL_STATES);
export const WorkRemoteControlStateSchema = z.union([RemoteControlStateSchema, z.boolean()]);

export const RemoteControlWorkValueSchema = z.union([
  z.strictObject({ delivered: z.boolean(), state: z.literal('on'), url: z.string().optional() }),
  z.strictObject({ delivered: z.boolean(), state: RemoteControlStateSchema.exclude(['on']) }),
  z.strictObject({ delivered: z.boolean() }),
]);

export type RemoteControlWorkValue = z.infer<typeof RemoteControlWorkValueSchema>;

export function isRetryableRemoteControlFailure(reason: string): boolean {
  return reason === 'busy' || reason === 'unreachable';
}
