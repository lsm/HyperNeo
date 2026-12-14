import type { NeoPublication } from '@hyperneo/shared/types/neo-publication';
import { cleanup, render, waitFor } from '@testing-library/preact';
import { options } from 'preact';
import { afterEach, describe, expect, it } from 'vitest';
import { NeoPublicConversation } from '../NeoPublicConversation.tsx';
import { projectNeoPublicConversation } from '../public-conversation.ts';

const conversationId = '10000000-0000-4000-8000-000000000001';
const root = `neo:${conversationId}`;
const publication = (i: number, fields: Partial<NeoPublication> = {}): NeoPublication => ({
  conversationId,
  publicationId: `20000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
  shortText: `Update ${i}`,
  fullText: `### Update ${i}\n\nSynthetic reply **${i}**.`,
  links: [],
  sequence: i + 1,
  createdAt: new Date(Date.UTC(2026, 8, 30, 12, 0, i)).toISOString(),
  ...fields,
});
const conversation = (publications: NeoPublication[]) =>
  projectNeoPublicConversation(
    root,
    { conversationId, status: 'ready', items: [], nextAfter: 0, hasMore: false, hasEarlier: false },
    {
      conversationId,
      status: 'ready',
      items: publications,
      nextAfter: publications.length,
      hasMore: false,
      hasEarlier: false,
    }
  );

let rows = 0;
const prior = options.diffed;
options.diffed = (vnode) => {
  if (typeof vnode.type === 'function' && vnode.type.name === 'PublicEntry') rows++;
  prior?.(vnode);
};
afterEach(cleanup);

const view = (publications: NeoPublication[]) => (
  <NeoPublicConversation
    conversation={conversation(publications)}
    onOpenWork={() => {}}
    onOpenSession={() => {}}
    onQuote={() => {}}
    replyLabels={new Map()}
  />
);

const renders = (run: () => void) => {
  rows = 0;
  run();
  return rows;
};

describe('NeoPublicConversation message rendering', () => {
  it('re-renders only the messages whose data changed', async () => {
    const items = Array.from({ length: 200 }, (_, i) => publication(i));
    let app!: ReturnType<typeof render>;
    expect(renders(() => (app = render(view(items))))).toBe(200);
    expect(renders(() => app.rerender(view(items)))).toBe(0);
    const changed = items.map((item, i) =>
      i === 7 ? publication(7, { shortText: 'Changed update', fullText: 'Changed update' }) : item
    );
    expect(renders(() => app.rerender(view(changed)))).toBe(1);
    await waitFor(() => expect(app.container.textContent).toContain('Changed update'));
  });
});
