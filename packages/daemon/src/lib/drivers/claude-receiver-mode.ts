import superpipe, { type PipelineAPI } from 'superpipe';
import type { ClaudeLiveSession } from './claude-desktop-adapter.ts';
import { requireClaudePeerOwner } from './claude-session-owner.ts';
import type { Rejected } from './types.ts';
import { reject } from './work-operations.ts';

export function claudeReceiverClass(
  mode: string | null | undefined
): { value: 'bypass' | 'prompting' } | { reason: Rejected } {
  if (mode === 'bypassPermissions') return { value: 'bypass' };
  return mode && ['auto', 'default', 'acceptEdits', 'dontAsk', 'plan'].includes(mode)
    ? { value: 'prompting' }
    : {
        reason: reject(
          'unsupported',
          'Claude receiver permission mode is unknown; no inbox message was sent.'
        ),
      };
}

export const readClaudeSenderMode = (superpipe({})('read-claude-sender-mode') as PipelineAPI)
  .input(['sessionId', 'live', 'readMode'])
  .pipe(requireClaudePeerOwner, ['sessionId', 'live'], 'result:mode')
  .pipe(
    (readMode: () => Promise<string | null>) => readMode().catch(() => null),
    'readMode',
    'receiverMode'
  )
  .pipe(claudeReceiverClass, 'receiverMode', 'result:mode')
  .endAsync('mode') as (
  sessionId: string,
  live: readonly ClaudeLiveSession[],
  readMode: () => Promise<string | null>
) => Promise<'bypass' | 'prompting' | Rejected>;
