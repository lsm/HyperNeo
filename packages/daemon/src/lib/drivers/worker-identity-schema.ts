import { z } from 'zod';
import { WorkRemoteControlStateSchema } from './remote-control-state.ts';
export const WorkerIdentitySchema = z.object({
  id: z.string(),
  adapter: z.string(),
  name: z.string().nullable(),
  label: z.string(),
  daemon: z.string().optional(),
});
export const WorkerOpenSourceSchema = WorkerIdentitySchema.extend({
  provider: z.string(),
  link: z.string().nullable(),
  attach: z.string().optional(),
  remoteControl: WorkRemoteControlStateSchema.optional(),
  remoteControlDetail: z.string().optional(),
  sameMachine: z.literal(true).optional(),
});
