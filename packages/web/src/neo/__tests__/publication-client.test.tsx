import type { MessageHub } from '@hyperneo/shared';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  admitPublicationCursor,
  admitPublicationLifetime,
  type PublicationPage,
  presentPublicationPage,
  readNeoPublications,
} from '../publication-client.ts';
import { useNeo } from '../useNeo.ts';

const hookRequest = vi.hoisted(() => vi.fn());
vi.mock('../../lib/connection-manager.ts', () => ({
  connectionManager: {
    getHub: async () => ({
      isConnected: () => true,
      request: hookRequest,
      onEvent: () => () => {},
      onConnection: () => () => {},
    }),
  },
}));
vi.mock('../../lib/session-store.ts', () => ({
  SessionStore: class {
    async select() {}
    async destroy() {}
  },
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const conversationId = '10000000-0000-4000-8000-000000000001';
const foreignId = '10000000-0000-4000-8000-000000000002';
const page = { conversationId, after: 0, limit: 50 };
const current = () => true;
function item(sequence = 1) {
  return {
    conversationId,
    publicationId: `20000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`,
    sequence,
    createdAt: '2026-09-30T08:00:00.000Z',
    askOrigin: { sessionId: `neo:${conversationId}`, messageId: 'original-ask' },
    producerInput: { sessionId: 'holder:research', messageId: 'return-input' },
    shortText: 'Two differences are worth checking.',
    fullText: '**Full details**\n\nKeep as a draft.',
    links: [{ kind: 'project', id: 'research', label: '查看对照 ↗' }],
  };
}
function response(
  items: readonly unknown[] = [item()],
  nextAfter = (items.at(-1) as { sequence: number } | undefined)?.sequence ?? 0
) {
  return { ok: true, conversationId, items, nextAfter };
}
function transport(value: unknown = response()) {
  const request = vi.fn(async () => value);
  const hub = { request } as unknown as MessageHub;
  const getHub = vi.fn(async () => hub);
  return { request, hub, getHub };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe('authored publication client', () => {
  it('keeps the text codes of a daemon message and refuses malformed ones', () => {
    const row = {
      ...item(),
      textCodes: [{ code: 'question.overdueStep', params: { title: 'Ship it' } }],
    };
    expect(presentPublicationPage(response([row]), page)).toEqual({
      value: { state: 'ready', items: [row], nextAfter: 1 },
    });
    for (const textCodes of ['text', [null], [{ code: 1, params: {} }], [{ code: 'a' }]])
      expect(presentPublicationPage(response([{ ...row, textCodes }]), page)).toEqual({
        reason: { state: 'unavailable' },
      });
  });

  it('retains a path-free handoff and refuses malformed or path-bearing references', () => {
    const reference = {
      type: 'handoff' as const,
      daemonId: conversationId,
      artifactId: 'a'.repeat(64),
      sha256: 'a'.repeat(64),
      sessionId: 'worker',
      name: 'report.md',
      byteLength: 12,
    };
    const row = { ...item(), artifacts: [reference] };
    expect(presentPublicationPage(response([row]), page)).toEqual({
      value: { state: 'ready', items: [row], nextAfter: 1 },
    });
    for (const invalid of [
      { ...reference, path: '/private/evidence/report.md' },
      { ...reference, sha256: 'b'.repeat(64) },
      { ...reference, name: '../report.md' },
    ]) {
      expect(presentPublicationPage(response([{ ...item(), artifacts: [invalid] }]), page)).toEqual(
        { reason: { state: 'unavailable' } }
      );
    }
  });
  it('pins pure cursor and lifetime gates', () => {
    expect(admitPublicationCursor(page)).toEqual({ value: page });
    expect(admitPublicationLifetime(true)).toEqual({ value: true });
    expect(admitPublicationLifetime(false)).toEqual({ reason: { state: 'stale' } });
    expect(presentPublicationPage(response(), page)).toEqual({
      value: { state: 'ready', items: [item()], nextAfter: 1 },
    });
  });

  it('preserves optional session references and rejects malformed session ids', () => {
    const row = { ...item(), session: 'codex-desktop:synthetic-thread' };
    expect(presentPublicationPage(response([row]), page)).toEqual({
      value: { state: 'ready', items: [row], nextAfter: 1 },
    });
    expect(presentPublicationPage(response([{ ...row, session: '' }]), page)).toEqual({
      reason: { state: 'unavailable' },
    });
  });

  it('preserves an optional card reference through the publication reader', async () => {
    const card = { askId: 'ask-plan', questionId: 'confirm-plan' };
    const row = { ...item(), card };
    const io = transport(response([row]));
    expect(await readNeoPublications({ conversationId, after: 0 }, io.getHub, current)).toEqual({
      state: 'ready',
      items: [row],
      nextAfter: 1,
    });
    expect(
      presentPublicationPage(response([{ ...item(), card: { askId: 'ask-plan' } }]), page)
    ).toEqual({ reason: { state: 'unavailable' } });
  });

  it('preserves the speaker and rejects an unknown one', () => {
    const row = { ...item(), publishedBy: 'neo' };
    expect(presentPublicationPage(response([row]), page)).toEqual({
      value: { state: 'ready', items: [row], nextAfter: 1 },
    });
    expect(presentPublicationPage(response([{ ...row, publishedBy: 'human' }]), page)).toEqual({
      reason: { state: 'unavailable' },
    });
  });

  it('calls only the bounded authored operation and preserves all authored bytes and attribution', async () => {
    const io = transport();
    expect(await readNeoPublications({ conversationId, after: 0 }, io.getHub, current)).toEqual({
      state: 'ready',
      items: [item()],
      nextAfter: 1,
    });
    expect(io.request).toHaveBeenCalledExactlyOnceWith('operation.invoke', {
      name: 'neo.publication.read',
      input: page,
    });
    expect(io.request.mock.calls).toHaveLength(1);
  });

  it('reads a newly authored reply without inferred input attribution', async () => {
    const authored: Partial<ReturnType<typeof item>> = item();
    delete authored.askOrigin;
    delete authored.producerInput;
    const io = transport({ ok: true, conversationId, items: [authored], nextAfter: 1 });
    expect(await readNeoPublications(page, io.getHub, current)).toEqual({
      state: 'ready',
      items: [authored],
      nextAfter: 1,
    });
  });

  it('reads a verbatim reply with one text field and refuses a split reply without one', async () => {
    const { shortText: _dropped, ...verbatim } = item();
    const row = { ...verbatim, verbatim: true };
    expect(
      await readNeoPublications(
        page,
        transport({ ok: true, conversationId, items: [row], nextAfter: 1 }).getHub,
        current
      )
    ).toEqual({ state: 'ready', items: [row], nextAfter: 1 });
    expect(
      await readNeoPublications(
        page,
        transport({ ok: true, conversationId, items: [verbatim], nextAfter: 1 }).getHub,
        current
      )
    ).toMatchObject({ state: 'unavailable' });
    expect(
      await readNeoPublications(
        page,
        transport({
          ok: true,
          conversationId,
          items: [{ ...item(), verbatim: true }],
          nextAfter: 1,
        }).getHub,
        current
      )
    ).toMatchObject({ state: 'unavailable' });
  });

  it('preserves explicit human references and refuses malformed references', async () => {
    const authored = { ...item(), replyTo: [foreignId] };
    expect(
      await readNeoPublications(page, transport(response([authored])).getHub, current)
    ).toEqual({
      state: 'ready',
      items: [authored],
      nextAfter: 1,
    });
    for (const replyTo of [null, 'bad', ['not-an-id'], [17]])
      expect(
        await readNeoPublications(
          page,
          transport({ ok: true, conversationId, items: [{ ...item(), replyTo }], nextAfter: 1 })
            .getHub,
          current
        )
      ).toMatchObject({ state: 'unavailable' });
  });

  it.each([
    { conversationId: 'legacy-root', after: 0 },
    { conversationId, after: -1 },
    { conversationId, after: 0.5 },
    { conversationId, after: Number.MAX_SAFE_INTEGER + 1 },
    { conversationId, after: 0, limit: 0 },
    { conversationId, after: 0, limit: 101 },
    { conversationId, after: 0, limit: 1.5 },
  ])('rejects invalid cursor %o before connecting', async (input) => {
    const io = transport();
    expect(await readNeoPublications(input, io.getHub, current)).toEqual({ state: 'unavailable' });
    expect(io.getHub).not.toHaveBeenCalled();
    expect(io.request).not.toHaveBeenCalled();
  });

  it('does not connect for an expired lifetime', async () => {
    const io = transport();
    expect(await readNeoPublications(page, io.getHub, () => false)).toEqual({ state: 'stale' });
    expect(io.getHub).not.toHaveBeenCalled();
  });

  it('rechecks lifetime after connection and before invocation', async () => {
    const io = transport();
    const connection = deferred<MessageHub>();
    let alive = true;
    const flight = readNeoPublications(
      page,
      () => connection.promise,
      () => alive
    );
    alive = false;
    connection.resolve(io.hub);
    expect(await flight).toEqual({ state: 'stale' });
    expect(io.request).not.toHaveBeenCalled();
  });

  it.each(['resolve', 'reject'] as const)(
    'ignores late %s after a view generation changes',
    async (finish) => {
      const pending = deferred<unknown>();
      const io = transport();
      io.request.mockImplementation(() => pending.promise);
      let generation = 1;
      const flight = readNeoPublications(page, io.getHub, () => generation === 1);
      await waitFor(() => expect(io.request).toHaveBeenCalledTimes(1));
      generation = 2;
      if (finish === 'resolve') pending.resolve(response());
      else pending.reject(new Error('old transport'));
      expect(await flight).toEqual({ state: 'stale' });
    }
  );

  it('captures the cursor before awaits without mutating the caller input', async () => {
    const io = transport();
    const connection = deferred<MessageHub>();
    const mutable = { ...page };
    const flight = readNeoPublications(mutable, () => connection.promise, current);
    mutable.conversationId = foreignId;
    mutable.after = 99;
    connection.resolve(io.hub);
    expect(await flight).toEqual({ state: 'ready', items: [item()], nextAfter: 1 });
    expect(io.request).toHaveBeenCalledWith('operation.invoke', {
      name: 'neo.publication.read',
      input: page,
    });
    expect(mutable.after).toBe(99);
  });

  it.each([
    null,
    {},
    { ok: false, reason: 'conversation_not_found' },
    'raw SDK text',
    { ...response(), conversationId: foreignId },
    { ...response(), items: null },
    response([], 1),
    response([item()], 2),
    response([item(2), item(1)], 1),
    response([item(), item(2), { ...item(3), publicationId: item().publicationId }], 3),
  ])('fails closed on invalid or refused page %o', async (value) => {
    const io = transport(value);
    expect(await readNeoPublications(page, io.getHub, current)).toEqual({ state: 'unavailable' });
  });

  it('parses a verbatim row without a short text and refuses one carrying it', async () => {
    const row = { ...item(), verbatim: true, shortText: undefined };
    const io = transport(response([row]));
    const result = await readNeoPublications(page, io.getHub, current);
    expect(result).toMatchObject({
      state: 'ready',
      items: [{ verbatim: true, fullText: row.fullText }],
      nextAfter: 1,
    });
    const mixed = transport(response([{ ...item(), verbatim: true }]));
    expect(await readNeoPublications(page, mixed.getHub, current)).toEqual({
      state: 'unavailable',
    });
  });

  it('refuses a verbatim flag without full text or a missing flag without short text', async () => {
    const bare = transport(response([{ ...item(), shortText: undefined }]));
    expect(await readNeoPublications(page, bare.getHub, current)).toEqual({
      state: 'unavailable',
    });
    const empty = transport(response([{ ...item(), verbatim: true, fullText: '' }]));
    expect(await readNeoPublications(page, empty.getHub, current)).toEqual({
      state: 'unavailable',
    });
  });

  it('admits a maximum-size deliverable unchanged and refuses a long ordinary body', async () => {
    const letter = { ...item(), verbatim: true, shortText: undefined, deliverable: true };
    letter.fullText = `Dear Sam,\n\n${'The handover notes run through the whole week. '.repeat(1300)}`;
    expect(letter.fullText.length).toBeGreaterThan(60000);
    const ceiling = { ...letter, fullText: 'x'.repeat(64000) };
    expect(await readNeoPublications(page, transport(response([ceiling])).getHub, current)).toEqual(
      {
        state: 'ready',
        items: [{ ...ceiling, links: [{ kind: 'project', id: 'research', label: '查看对照 ↗' }] }],
        nextAfter: 1,
      }
    );
    expect(
      await readNeoPublications(page, transport(response([letter])).getHub, current)
    ).toMatchObject({ state: 'ready', items: [{ deliverable: true, fullText: letter.fullText }] });
    const plain = { ...item(), verbatim: true, shortText: undefined };
    plain.fullText = 'x'.repeat(16001);
    expect(await readNeoPublications(page, transport(response([plain])).getHub, current)).toEqual({
      state: 'unavailable',
    });
    const tooLong = { ...letter };
    tooLong.fullText = 'x'.repeat(64001);
    expect(await readNeoPublications(page, transport(response([tooLong])).getHub, current)).toEqual(
      {
        state: 'unavailable',
      }
    );
  });

  it.each([
    { conversationId: foreignId },
    { publicationId: 'raw-transcript-id' },
    { sequence: 0 },
    { createdAt: 'bad-date' },
    { shortText: '' },
    { shortText: 'x'.repeat(4001) },
    { fullText: 'x'.repeat(16001) },
    { askOrigin: { sessionId: 'holder', messageId: '' } },
    { producerInput: null },
    { links: [{ kind: 'url', id: 'https://example.invalid', label: 'unsafe' }] },
    { links: [{ kind: 'work', id: 'work', label: '' }] },
    { links: Array(17).fill(item().links[0]) },
  ])('refuses malformed authored metadata %o', async (patch) => {
    const io = transport(response([{ ...item(), ...patch } as ReturnType<typeof item>]));
    expect(await readNeoPublications(page, io.getHub, current)).toEqual({ state: 'unavailable' });
  });

  it('keeps empty-tail cursor stable and accepts maximum bounded pages without auto-fetching', async () => {
    const empty = transport(response([], 25));
    expect(await readNeoPublications({ ...page, after: 25 }, empty.getHub, current)).toEqual({
      state: 'ready',
      items: [],
      nextAfter: 25,
    });
    const items = Array.from({ length: 100 }, (_, i) => item(i + 1));
    const io = transport(response(items));
    expect(await readNeoPublications({ ...page, limit: 100 }, io.getHub, current)).toEqual({
      state: 'ready',
      items,
      nextAfter: 100,
    });
    expect(io.request).toHaveBeenCalledTimes(1);
    expect(await readNeoPublications({ ...page, limit: 99 }, io.getHub, current)).toEqual({
      state: 'unavailable',
    });
  });

  it('leaves transport failure retryable without treating failure as empty history', async () => {
    const io = transport();
    io.request.mockRejectedValueOnce(new Error('disconnect'));
    expect(await readNeoPublications(page, io.getHub, current)).toEqual({ state: 'unavailable' });
    expect(await readNeoPublications(page, io.getHub, current)).toEqual({
      state: 'ready',
      items: [item()],
      nextAfter: 1,
    });
    expect(io.request).toHaveBeenCalledTimes(2);
  });

  it('ignores a connection failure after unmount but reports a current failure', async () => {
    const connection = deferred<MessageHub>();
    let alive = true;
    const flight = readNeoPublications(
      page,
      () => connection.promise,
      () => alive
    );
    alive = false;
    connection.reject(new Error('old connect'));
    expect(await flight).toEqual({ state: 'stale' });
    expect(
      await readNeoPublications(
        page,
        async () => {
          throw new Error('connect');
        },
        current
      )
    ).toEqual({ state: 'unavailable' });
  });
});

function Probe() {
  const neo = useNeo();
  return (
    <button
      onClick={() =>
        void neo
          .readPublications(page, transport().getHub, () => false)
          .then((read) => {
            hookRequest('read-result', read.state);
          })
      }
    >
      Read publications
    </button>
  );
}
describe('useNeo client build reachability', () => {
  it('retains the reusable reader while the consumer starts bounded publication reads', async () => {
    hookRequest.mockResolvedValue({
      ok: true,
      sessionId: `neo:${conversationId}`,
      projects: [],
      work: [],
    });
    render(<Probe />);
    await waitFor(() => expect(hookRequest).toHaveBeenCalled());
    await waitFor(() =>
      expect(
        hookRequest.mock.calls.some((call) => call[1]?.name === 'neo.conversation.timeline.read')
      ).toBe(true)
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Read publications' }));
    });
    await waitFor(() => expect(hookRequest).toHaveBeenCalledWith('read-result', 'stale'));
  });
});

describe('presentPublicationPage revisions', () => {
  const original = item();
  const saved = {
    revisionId: original.publicationId,
    shortText: original.shortText,
    fullText: original.fullText,
    createdAt: original.createdAt,
    producerInput: original.producerInput,
    askOrigin: original.askOrigin,
    awaiting: 'The review is pending.',
  };
  const revised = () => ({
    ...item(),
    revisionId: '30000000-0000-4000-8000-000000000003',
    editedAt: '2026-09-30T09:00:00.000Z',
    editedBy: 'holder:research',
    answerInput: { sessionId: 'holder:research', messageId: 'neo-forward:follow-up-ask:0' },
    answerOrigin: { sessionId: 'neo', messageId: 'follow-up-ask' },
    shortText: 'Updated summary',
    fullText: 'Updated **detail**',
    revisions: [saved],
  });

  it('reads origin-less revisions alongside legacy attributed replies', () => {
    const authored: Partial<ReturnType<typeof item>> = item(2);
    delete authored.askOrigin;
    delete authored.producerInput;
    const history = {
      revisionId: '40000000-0000-4000-8000-000000000004',
      shortText: 'Earlier summary',
      fullText: 'Earlier details',
      createdAt: original.createdAt,
    };
    const revised = { ...authored, revisions: [history] };
    expect(
      presentPublicationPage(
        { ok: true, conversationId, items: [item(), revised], nextAfter: 2 },
        page
      )
    ).toEqual({
      value: { state: 'ready', items: [item(), revised], nextAfter: 2 },
    });
  });

  it('preserves the current message and all earlier authored versions', () => {
    expect(presentPublicationPage(response([revised()]), page)).toEqual({
      value: { state: 'ready', items: [revised()], nextAfter: 1 },
    });
  });

  it.each([
    { revisionId: 'invalid' },
    { answerInput: { sessionId: '' } },
    { answerOrigin: { sessionId: '' } },
    { revisions: [{ ...saved, askOrigin: { sessionId: '' } }] },
    { revisions: {} },
    { revisions: [null] },
    { revisions: [{ ...saved, revisionId: 'invalid' }] },
    { revisions: [{ ...saved, fullText: '' }] },
    { revisions: [{ ...saved, createdAt: 'invalid' }] },
    { revisions: [{ ...saved, producerInput: { sessionId: '' } }] },
    { revisions: [{ ...saved, awaiting: 1 }] },
    { revisions: [saved, saved] },
    { revisions: [{ ...saved, revisionId: revised().revisionId }] },
  ])('rejects malformed revision data %j', (fields) => {
    expect(presentPublicationPage(response([{ ...revised(), ...fields }]), page)).toEqual({
      reason: { state: 'unavailable' },
    });
  });

  it('keeps the registered artifacts a publication carries', () => {
    const artifacts = [
      { daemonId: 'd1', artifactId: 'a1', title: 'Layout report', kind: 'html', byteLength: 86016 },
    ];
    const items = [{ ...item(), artifacts }];
    expect(presentPublicationPage({ ok: true, conversationId, items, nextAfter: 1 }, page)).toEqual(
      {
        value: { state: 'ready', items, nextAfter: 1 },
      }
    );
  });

  it.each([
    { artifacts: {} },
    { artifacts: [{ daemonId: 'd1', artifactId: 'a1', title: 'x', kind: 'exe', byteLength: 1 }] },
    { artifacts: [{ daemonId: 'd1', artifactId: '', title: 'x', kind: 'html', byteLength: 1 }] },
    { artifacts: [{ daemonId: 'd1', artifactId: 'a1', title: 'x', kind: 'html', byteLength: -1 }] },
  ])('rejects malformed artifact references %j', (fields) => {
    expect(presentPublicationPage(response([{ ...item(), ...fields }]), page)).toEqual({
      reason: { state: 'unavailable' },
    });
  });

  it('does not require revision metadata for an unchanged historical message', () => {
    expect(presentPublicationPage(response([original]), page)).toEqual({
      value: { state: 'ready', items: [original], nextAfter: 1 },
    });
  });
});

describe('card reply publication metadata', () => {
  const cardReply = {
    sourceMessageIds: ['30000000-0000-4000-8000-000000000001'],
    askId: 'ask',
    questionId: 'question',
    mutationId: '40000000-0000-4000-8000-000000000001',
  };
  const { askId: _askId, ...standalone } = cardReply;
  it.each([cardReply, standalone])(
    'retains the typed association across repeated page reads',
    async (cardReply) => {
      const wire = { ...item(), cardReply };
      const { getHub } = transport(response([wire]));
      const first = await readNeoPublications(page, getHub, current);
      expect(first).toMatchObject({ state: 'ready', items: [{ cardReply }] });
      expect(await readNeoPublications(page, getHub, current)).toEqual(first);
    }
  );
  it.each([
    { ...cardReply, sourceMessageIds: [] },
    { ...cardReply, mutationId: 'bad' },
    { ...cardReply, questionId: '' },
  ])('rejects malformed associations %o', (invalid) => {
    expect(presentPublicationPage(response([{ ...item(), cardReply: invalid }]), page)).toEqual({
      reason: { state: 'unavailable' },
    });
  });
});
