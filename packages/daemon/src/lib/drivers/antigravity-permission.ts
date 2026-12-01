import { z } from 'zod';
import type { NeoWorkerPermissionMode } from '@hyperneo/shared/types/settings';
import { replyCommandPermission } from './reply-command-permission.ts';

const Options = z.object({
  options: z.array(z.object({ optionId: z.string(), kind: z.string() })),
});
const PermissionRequest = z.object({
  toolCall: z.object({
    kind: z.literal('execute'),
    rawInput: z.object({ CommandLine: z.string() }),
  }),
});

export function antigravityPermissionOutcome(
  params: unknown,
  permissionMode?: NeoWorkerPermissionMode
) {
  return replyCommandPermission(
    Options.safeParse(params).data?.options ?? [],
    PermissionRequest.safeParse(params).data?.toolCall.rawInput.CommandLine,
    process.platform,
    permissionMode === 'bypassPermissions'
  );
}
