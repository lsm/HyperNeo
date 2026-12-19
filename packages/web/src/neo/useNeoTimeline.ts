import type { NeoAnsweredCard } from '@hyperneo/shared/types/neo-answered-card';
import type { NeoConversationTimelinePage } from '@hyperneo/shared/types/neo-conversation-timeline';
import type { NeoPublication } from '@hyperneo/shared/types/neo-publication';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { connectionManager } from '../lib/connection-manager.ts';
import type { NeoAskItem } from './conversation-ask-client.ts';
import { readNeoTimeline, type TimelineRead } from './timeline-client.ts';

export type NeoTimelineRow = NeoConversationTimelinePage['rows'][number];
export type NeoTimelineState = {
  conversationId: string | null;
  status: 'idle' | 'loading' | 'ready' | 'unavailable';
  rows: readonly NeoTimelineRow[];
  firstCursor: string | null;
  hasEarlier: boolean;
};
export type NeoAskState = Pick<NeoTimelineState, 'conversationId' | 'status' | 'hasEarlier'> & {
  items: readonly NeoAskItem[];
};
export type NeoPublicationState = Pick<
  NeoTimelineState,
  'conversationId' | 'status' | 'hasEarlier'
> & {
  items: readonly NeoPublication[];
};

const HEAD = 50;
const RANK = { human: 0, publication: 1, answer: 5 } as const;
const empty = (conversationId: string | null): NeoTimelineState => ({
  conversationId,
  status: 'idle',
  rows: [],
  firstCursor: null,
  hasEarlier: false,
});

export function publicationConversationId(sessionId: string | null): string | null {
  const id = sessionId?.startsWith('neo:') ? sessionId.slice(4) : null;
  return id && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
    ? id
    : null;
}

const before = (a: NeoTimelineRow, b: NeoTimelineRow) =>
  a.timeMs - b.timeMs ||
  RANK[a.kind] - RANK[b.kind] ||
  (a.stableId < b.stableId ? -1 : a.stableId > b.stableId ? 1 : 0) ||
  0;

export function placeTimelineHead(
  state: NeoTimelineState,
  page: NeoConversationTimelinePage
): NeoTimelineState {
  const shown = new Set(page.rows.map((row) => row.key));
  const first = page.rows[0];
  const joined = !page.hasMore || state.rows.some((row) => shown.has(row.key));
  const older =
    first && joined && page.hasMore ? state.rows.filter((r) => before(r, first) < 0) : [];
  return {
    ...state,
    status: 'ready',
    rows: [...older, ...page.rows],
    firstCursor: older.length ? state.firstCursor : page.firstCursor,
    hasEarlier: older.length ? state.hasEarlier : page.hasMore,
  };
}

export function placeTimelineReset(
  state: NeoTimelineState,
  page: NeoConversationTimelinePage
): NeoTimelineState {
  return {
    ...state,
    status: 'ready',
    rows: page.rows,
    firstCursor: page.firstCursor,
    hasEarlier: page.hasMore,
  };
}

export function placeTimelineEarlier(
  state: NeoTimelineState,
  page: NeoConversationTimelinePage
): NeoTimelineState {
  const held = new Set(state.rows.map((row) => row.key));
  return {
    ...state,
    status: 'ready',
    rows: [...page.rows.filter((row) => !held.has(row.key)), ...state.rows],
    firstCursor: page.firstCursor ?? state.firstCursor,
    hasEarlier: page.hasMore,
  };
}

export function useNeoTimeline(rootSessionId: string | null) {
  const conversationId = publicationConversationId(rootSessionId);
  const root = useRef(conversationId);
  root.current = conversationId;
  const earlier = useRef(() => {});
  const held = useRef<NeoTimelineState | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<NeoTimelineState>(() => empty(conversationId));

  useEffect(() => {
    let disposed = false;
    let inFlight = false;
    let pending = false;
    let pendingReset = false;
    const carried = held.current;
    let value = carried?.conversationId === conversationId ? carried : empty(conversationId);
    let unsubscribe = () => {};
    let reconnect = () => {};
    const current = () => !disposed && root.current === conversationId;
    const publish = (next: NeoTimelineState) => {
      if (!current()) return;
      value = next;
      held.current = next;
      setState(next);
    };
    publish(value);
    if (!conversationId)
      return () => {
        disposed = true;
      };
    void connectionManager
      .getHub()
      .then((hub) => {
        if (!current()) return;
        const run = async (
          read: () => Promise<TimelineRead>,
          place: typeof placeTimelineHead,
          reset = false
        ) => {
          if (!current()) return;
          if (inFlight) {
            pending = true;
            pendingReset ||= reset;
            return;
          }
          inFlight = true;
          pending = false;
          const start = value;
          if (start.status === 'idle' || place === placeTimelineEarlier)
            publish({ ...start, status: 'loading' });
          const result = await read();
          inFlight = false;
          if (!current() || result.state === 'stale') return;
          publish(
            result.state === 'ready'
              ? place(start, result.page)
              : { ...start, status: 'unavailable' }
          );
          if (pending) {
            const again = pendingReset;
            pending = false;
            pendingReset = false;
            void refresh(again);
          }
        };
        const request = (limit: number, cursor?: string) =>
          readNeoTimeline(
            {
              conversationId,
              direction: 'older',
              limit,
              ...(cursor ? { cursor } : {}),
            },
            async () => hub,
            current
          );
        const readWindow = async (): Promise<TimelineRead> => {
          const oldest = value.rows[0];
          const head = await request(Math.min(100, Math.max(HEAD, value.rows.length)));
          if (head.state !== 'ready' || !oldest) return head;
          let page = head.page;
          while (
            page.hasMore &&
            page.firstCursor &&
            page.rows[0] &&
            before(page.rows[0], oldest) > 0
          ) {
            const older = await request(100, page.firstCursor);
            if (older.state !== 'ready') return older;
            page = {
              ...page,
              rows: [...older.page.rows, ...page.rows],
              firstCursor: older.page.firstCursor,
              hasMore: older.page.hasMore,
            };
          }
          return { state: 'ready', page };
        };
        const refresh = (reset = false) =>
          run(
            reset ? () => request(HEAD) : readWindow,
            reset ? placeTimelineReset : placeTimelineHead,
            reset
          );
        earlier.current = () => {
          if (!value.hasEarlier || !value.firstCursor || value.status !== 'ready') return;
          const cursor = value.firstCursor;
          void run(() => request(20, cursor), placeTimelineEarlier);
        };
        const offChanged = hub.onEvent('neo.changed', () => void refresh());
        const offEdited = hub.onEvent(
          'neo.publications.changed',
          (event: { conversationId?: unknown } | undefined) => {
            if (event?.conversationId === conversationId) void refresh();
          }
        );
        unsubscribe = () => {
          offChanged();
          offEdited();
        };
        reconnect = hub.onConnection((connection) => {
          if (connection === 'connected') void refresh(true);
        });
        void refresh();
      })
      .catch(() => publish({ ...value, status: 'unavailable' }));
    return () => {
      disposed = true;
      earlier.current = () => {};
      unsubscribe();
      reconnect();
    };
  }, [conversationId, attempt]);

  const shown = state.conversationId === conversationId ? state : empty(conversationId);
  return useMemo(() => {
    const rest = {
      conversationId: shown.conversationId,
      status: shown.status,
      hasEarlier: shown.hasEarlier,
    };
    return {
      rows: shown.rows,
      asks: {
        ...rest,
        items: shown.rows.flatMap((row) => (row.kind === 'human' ? [row.ask] : [])),
      } satisfies NeoAskState,
      publications: {
        ...rest,
        items: shown.rows.flatMap((row) => (row.kind === 'publication' ? [row.publication] : [])),
      } satisfies NeoPublicationState,
      answeredCards: shown.rows.flatMap((row): NeoAnsweredCard[] =>
        row.kind === 'answer' ? [row.answer] : []
      ),
      loadEarlier: () => earlier.current(),
      retry: () => setAttempt((number) => number + 1),
    };
  }, [shown]);
}
