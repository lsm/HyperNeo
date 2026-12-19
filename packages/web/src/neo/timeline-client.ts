import type { MessageHub } from '@hyperneo/shared';
import type { NeoConversationTimelinePage } from '@hyperneo/shared/types/neo-conversation-timeline';
import superpipe, { type PipelineAPI } from 'superpipe';
import { invokeOperation } from '../lib/operations.ts';

export type TimelineRequest = {
  conversationId: string;
  direction: 'older' | 'forward';
  cursor?: string;
  limit: number;
};
export type TimelineRead =
  | { state: 'ready'; page: NeoConversationTimelinePage }
  | { state: 'unavailable' }
  | { state: 'stale' };

export function presentTimelinePage(
  response: unknown,
  request: TimelineRequest
): { value: TimelineRead } {
  const page = response as Partial<NeoConversationTimelinePage> | null;
  const keys = new Set(page?.rows?.map((row) => row.key));
  return {
    value:
      page?.conversationId === request.conversationId &&
      Array.isArray(page.rows) &&
      page.rows.length <= request.limit &&
      keys.size === page.rows.length &&
      typeof page.hasMore === 'boolean'
        ? { state: 'ready', page: page as NeoConversationTimelinePage }
        : { state: 'unavailable' },
  };
}

const read = (superpipe({})('neo-timeline-client') as PipelineAPI)
  .input(['request', 'getHub', 'current'])
  .pipe((getHub: () => Promise<MessageHub>) => getHub(), 'getHub', 'hub')
  .pipe(
    (hub: MessageHub, request: TimelineRequest) =>
      invokeOperation<unknown>(hub, 'neo.conversation.timeline.read', request),
    ['hub', 'request'],
    'response'
  )
  .pipe(presentTimelinePage, ['response', 'request'], 'result:read')
  .endAsync('read') as (
  request: TimelineRequest,
  getHub: () => Promise<MessageHub>,
  current: () => boolean
) => Promise<TimelineRead>;

export async function readNeoTimeline(
  request: TimelineRequest,
  getHub: () => Promise<MessageHub>,
  current: () => boolean
): Promise<TimelineRead> {
  try {
    const result = await read(request, getHub, current);
    return current() ? result : { state: 'stale' };
  } catch {
    return current() ? { state: 'unavailable' } : { state: 'stale' };
  }
}
