import type { NeoAnsweredCard } from '@hyperneo/shared/types/neo-answered-card';
import type { NeoAskEntry, NeoQuestionEntry } from '@hyperneo/shared/types/neo-ask';
import type { NeoConversationAsk } from '@hyperneo/shared/types/neo-conversation-ask';
import type { NeoPublication } from '@hyperneo/shared/types/neo-publication';
import { describe, expect, it } from 'vitest';
import {
  admitNeoPublicSources,
  presentNeoPublicConversation,
  projectNeoPublicConversation,
  requireNeoPublicIdentities,
} from '../public-conversation.ts';
import type { NeoAskState } from '../useNeoTimeline.ts';
import type { NeoPublicationState } from '../useNeoTimeline.ts';

const id = '10000000-0000-4000-8000-000000000001';
const root = `neo:${id}`;
const at = '2026-09-30T20:00:00.000Z';
const ask = (sequence = 1, sessionId = root): NeoConversationAsk => ({
  conversationId: id,
  requestId: `ask-${sequence}`,
  sequence,
  createdAt: at,
  askOrigin: { sessionId, messageId: `ask-${sequence}` },
  content: [{ type: 'text', text: `Keep fictional draft ${sequence}.` }],
});
const publication = (sequence = 1): NeoPublication => ({
  conversationId: id,
  publicationId: `publication-${sequence}`,
  sequence,
  createdAt: at,
  askOrigin: ask().askOrigin,
  producerInput: { sessionId: 'holder:fictional', messageId: 'neo-consult:check:request' },
  shortText: 'The draft is ready.',
  fullText: '**Full detail**. Nothing was sent.',
  links: [{ kind: 'work', id: 'work:1', label: 'View the draft' }],
});
const asks = (items: readonly NeoConversationAsk[] = [ask()]): NeoAskState => ({
  conversationId: id,
  status: 'ready',
  items,
  hasEarlier: false,
});
const publications = (items: readonly NeoPublication[] = [publication()]): NeoPublicationState => ({
  conversationId: id,
  status: 'ready',
  items,
  hasEarlier: false,
});

const card = (questions: Partial<NeoQuestionEntry>[], inConversation = true): NeoAskEntry =>
  ({
    ask: { id: 'ask-card', title: 'Fictional card' },
    state: 'waiting',
    todos: [],
    doneCount: 0,
    inConversation,
    questions: questions.map((question, index) => ({
      id: `q-${index}`,
      text: `Fictional question ${index}?`,
      kind: 'yesno',
      state: 'open',
      createdAt: Date.parse(at) + 500,
      ...question,
    })),
  }) as unknown as NeoAskEntry;

describe('card questions in the conversation', () => {
  const keys = (result: ReturnType<typeof projectNeoPublicConversation>) =>
    result.entries.map((entry) =>
      entry.kind === 'ask'
        ? entry.ask.requestId
        : entry.kind === 'publication'
          ? entry.publication.publicationId
          : entry.kind === 'question'
            ? entry.question.id
            : entry.kind === 'answer'
              ? entry.answer.questionId
              : entry.key
    );

  it('includes standalone decisions without a matter or publication', () => {
    const standalone = card([{}, { heldAt: 1 }, { state: 'answered' }]).questions.map(
      ({ askId: _askId, ...question }) => ({ ...question, sessionId: root })
    );
    const sources = {
      asks: asks([]),
      publications: publications([]),
      standaloneQuestions: [
        ...standalone,
        { ...standalone[0], id: 'worker', sessionId: 'worker' },
        { ...standalone[0], id: 'other', sessionId: 'neo:other' },
      ],
    };
    const result = presentNeoPublicConversation(sources);
    expect(keys(result)).toEqual(['q-0', 'worker']);
  });

  it('keeps standalone choices after later messages when their shared source scrolls out', () => {
    const later = { ...ask(2), createdAt: '2026-09-30T20:00:01.000Z' };
    const standalone = card([{}, { createdAt: Date.parse(at) + 600 }]).questions.map(
      ({ askId: _askId, ...question }) => ({ ...question, sessionId: root, replyTo: ['ask-1'] })
    );
    const result = presentNeoPublicConversation({
      asks: { ...asks([later]), hasEarlier: true },
      publications: publications([]),
      standaloneQuestions: standalone.reverse(),
    });
    expect(keys(result)).toEqual(['ask-2', 'q-0', 'q-1']);
  });

  it('places each open question where it was asked, leaving out answered and held ones', () => {
    const later = { ...ask(2), createdAt: '2026-09-30T20:00:01.000Z' };
    const result = projectNeoPublicConversation(
      root,
      asks([ask(), later]),
      publications([]),
      [],
      [],
      [card([{}, { state: 'answered' }, { heldAt: Date.parse(at) }])]
    );
    expect(keys(result)).toEqual(['ask-1', 'q-0', 'ask-2']);
    expect(result.entries[1]).toMatchObject({
      kind: 'question',
      entry: { ask: { id: 'ask-card', title: 'Fictional card' } },
      question: { id: 'q-0', text: 'Fictional question 0?' },
    });
  });

  it('keeps a question asked before the loaded page above its first message', () => {
    const result = projectNeoPublicConversation(
      root,
      { ...asks([ask()]), hasEarlier: true },
      publications([]),
      [],
      [],
      [card([{ createdAt: Date.parse(at) - 60_000 }])]
    );
    expect(keys(result)).toEqual(['q-0', 'ask-1']);
  });

  it('uses snapshot membership and replaces open questions by ID even before their answer is loaded', () => {
    const answer = (questionId: string, answeredAt: number): NeoAnsweredCard => ({
      questionId,
      askId: 'ask-card',
      answeredAt,
      kind: 'yesno',
      answeredBy: 'button',
      text: 'Fictional question?',
      picked: [{ value: 'yes' }],
      more: 0,
    });
    const time = Date.parse(at);
    const args = [
      publications(),
      [],
      [],
      [card([{ id: 'older' }, { id: 'a' }, { id: 'open' }]), card([{ id: 'foreign' }], false)],
      [answer('z', time), answer('a', time), answer('older', time - 1)],
    ] as const;
    expect(
      keys(projectNeoPublicConversation(root, { ...asks(), hasEarlier: true }, ...args))
    ).toEqual(['older', 'ask-1', 'publication-1', 'a', 'z', 'open']);
    expect(keys(projectNeoPublicConversation(root, asks(), ...args))).toEqual([
      'older',
      'ask-1',
      'publication-1',
      'a',
      'z',
      'open',
    ]);
  });
});

describe('answers at a page boundary', () => {
  const answer = (questionId: string, answeredAt: number): NeoAnsweredCard => ({
    questionId,
    askId: 'ask-card',
    answeredAt,
    kind: 'yesno',
    answeredBy: 'button',
    text: 'Fictional question?',
    picked: [{ value: 'yes' }],
    more: 0,
  });
  it('keeps a loaded answer older than the oldest loaded message', () => {
    const time = Date.parse(at);
    const result = projectNeoPublicConversation(
      root,
      { ...asks(), hasEarlier: true },
      publications(),
      [],
      [],
      [],
      [answer('boundary', time - 10)]
    );
    expect(result.entries.map((entry) => entry.kind)).toEqual(['answer', 'ask', 'publication']);
  });

  it('keeps every answer of a page that holds only answers', () => {
    const result = projectNeoPublicConversation(
      root,
      { ...asks([]), hasEarlier: true },
      publications([]),
      [],
      [],
      [],
      [answer('a', 5), answer('b', 6)]
    );
    expect(result.entries.map((entry) => entry.kind)).toEqual(['answer', 'answer']);
  });
});

describe('durable public conversation projection', () => {
  it('keeps authored content, producer attribution and labelled detail without an SDK transcript', () => {
    const a = ask();
    const p = publication();
    const result = projectNeoPublicConversation(root, asks([a]), publications([p]));
    expect(result).toMatchObject({
      conversationId: id,
      status: 'ready',
      entries: [
        { kind: 'ask', ask: a },
        { kind: 'publication', publication: p, replyTo: a },
      ],
    });
    const reply = result.entries[1];
    if (reply.kind !== 'publication') throw new Error('Expected publication');
    expect(reply.publication).toBe(p);
    expect(reply.publication.producerInput?.sessionId).toBe('holder:fictional');
    expect(reply.publication.shortText).toBe('The draft is ready.');
    expect(reply.publication.fullText).toBe('**Full detail**. Nothing was sent.');
    expect(reply.publication.links).toEqual([
      { kind: 'work', id: 'work:1', label: 'View the draft' },
    ]);
    expect(result.entries.map((entry) => entry.key)).toEqual([
      JSON.stringify([id, 'ask', a.requestId]),
      JSON.stringify([id, 'publication', p.publicationId]),
    ]);
  });

  it('retains photos, Markdown and attachment text without rewriting the immutable ask', () => {
    const a = {
      ...ask(),
      content: [
        { type: 'text' as const, text: '**Draft**\nAttached file: fictional-notes.txt' },
        {
          type: 'image' as const,
          source: {
            type: 'base64' as const,
            media_type: 'image/png' as const,
            data: 'ZmFrZQ==',
          },
        },
      ],
    };
    const before = structuredClone(a);
    const result = projectNeoPublicConversation(root, asks([a]), publications([]));
    expect(result.entries).toMatchObject([{ kind: 'ask', ask: before }]);
    expect(a).toEqual(before);
  });

  it('joins the recorded session/message pair, not a newer ask or a message-only match', () => {
    const original = ask();
    const newer = ask(2);
    const wrongSession = ask(1, 'holder:other');
    const result = projectNeoPublicConversation(root, asks([original, newer]), publications());
    const reply = result.entries.find((entry) => entry.kind === 'publication');
    expect(reply).toMatchObject({ replyTo: original });
    const missing = projectNeoPublicConversation(root, asks([newer, wrongSession]), publications());
    expect(missing.entries.find((entry) => entry.kind === 'publication')).toMatchObject({
      replyTo: null,
    });
  });

  it('keeps delayed replies honest when the original ask is outside the retained window', () => {
    const result = projectNeoPublicConversation(
      root,
      { ...asks([]), hasEarlier: true },
      publications()
    );
    expect(result).toMatchObject({
      hasEarlier: true,
      entries: [{ kind: 'publication', publication: publication(), replyTo: null }],
    });
  });

  it('orders independent ledger timestamps deterministically with asks first on ties', () => {
    const laterAsk = { ...ask(2), createdAt: '2026-09-30T20:00:01.000Z' };
    const earlierReply = { ...publication(2), createdAt: '2026-09-30T19:59:59.000Z' };
    const a = [laterAsk, ask()];
    const p = [publication(), earlierReply];
    const first = projectNeoPublicConversation(root, asks(a), publications(p));
    const reordered = projectNeoPublicConversation(
      root,
      asks([...a].reverse()),
      publications([...p].reverse())
    );
    expect(first.entries).toEqual(reordered.entries);
    expect(
      first.entries.map((entry) =>
        entry.kind === 'ask'
          ? entry.ask.requestId
          : entry.kind === 'publication'
            ? entry.publication.publicationId
            : entry.kind === 'notices'
              ? entry.group.id
              : entry.kind === 'wake'
                ? entry.wake.scheduleId
                : entry.kind === 'question'
                  ? entry.question.id
                  : entry.answer.questionId
      )
    ).toEqual(['publication-2', 'ask-1', 'publication-1', 'ask-2']);
    expect(a[0]).toBe(laterAsk);
    expect(p[0].publicationId).toBe('publication-1');
    expect(first.entries[2].key).toBe(reordered.entries[2].key);
  });

  it.each(['idle', 'loading', 'unavailable', 'ready'] as const)(
    'preserves data while exposing %s client state instead of claiming readiness',
    (status) => {
      const result = projectNeoPublicConversation(root, { ...asks(), status }, publications());
      expect(result.status).toBe(
        status === 'ready' ? 'ready' : status === 'unavailable' ? 'unavailable' : 'loading'
      );
      expect(result.entries).toHaveLength(2);
      expect(projectNeoPublicConversation(root, asks(), { ...publications(), status }).status).toBe(
        result.status
      );
    }
  );

  it.each([null, 'ordinary', 'neo:invalid', 'neo:20000000-0000-4000-8000-000000000002'])(
    'refuses unavailable or switched root %s without leaking retained data',
    (sessionId) => {
      const result = projectNeoPublicConversation(sessionId, asks(), publications());
      expect(result.status).toBe('unavailable');
      expect(result.entries).toEqual([]);
      expect(admitNeoPublicSources(sessionId, asks(), publications())).toHaveProperty('reason');
    }
  );

  it.each(['asks', 'publications'] as const)('refuses a mismatched %s client', (which) => {
    const a = asks();
    const p = publications();
    if (which === 'asks') a.conversationId = 'other';
    else p.conversationId = 'other';
    expect(projectNeoPublicConversation(root, a, p).entries).toEqual([]);
  });

  it.each(['duplicate-id', 'duplicate-sequence', 'foreign', 'invalid-date', 'zero-sequence'])(
    'refuses %s rows in either ledger at the identity gate',
    (kind) => {
      const variants = <T extends NeoConversationAsk | NeoPublication>(one: T, two: T): T[] => {
        if (kind === 'duplicate-id') return [one, { ...one, sequence: 2 }];
        if (kind === 'duplicate-sequence') return [one, { ...two, sequence: 1 }];
        if (kind === 'foreign') return [{ ...one, conversationId: 'other' }];
        if (kind === 'invalid-date') return [{ ...one, createdAt: 'not-a-time' }];
        return [{ ...one, sequence: 0 }];
      };
      const a = asks(variants(ask(), ask(2)));
      const p = publications(variants(publication(), publication(2)));
      expect(requireNeoPublicIdentities({ asks: a, publications: publications() })).toHaveProperty(
        'reason'
      );
      expect(requireNeoPublicIdentities({ asks: asks(), publications: p })).toHaveProperty(
        'reason'
      );
      expect(projectNeoPublicConversation(root, a, publications()).entries).toEqual([]);
      expect(projectNeoPublicConversation(root, asks(), p).entries).toEqual([]);
    }
  );

  it('accepts a long loaded history of more than 500 rows', () => {
    const many = Array.from({ length: 501 }, (_, i) => ({
      ...ask(),
      sequence: i + 1,
      requestId: `ask-${i}`,
      askOrigin: { ...ask().askOrigin, messageId: `ask-${i}` },
    }));
    expect(
      requireNeoPublicIdentities({ asks: asks(many), publications: publications() })
    ).toHaveProperty('value');
  });

  it('allows identical raw ids across the two ledger namespaces without key collisions', () => {
    const p = { ...publication(), publicationId: ask().requestId };
    const result = projectNeoPublicConversation(root, asks(), publications([p]));
    expect(result.status).toBe('ready');
    expect(new Set(result.entries.map((entry) => entry.key)).size).toBe(2);
  });

  it('refuses an ask id that contradicts its immutable original message', () => {
    const a = asks([{ ...ask(), askOrigin: { ...ask().askOrigin, messageId: 'other' } }]);
    expect(requireNeoPublicIdentities({ asks: a, publications: publications() })).toHaveProperty(
      'reason'
    );
    expect(projectNeoPublicConversation(root, a, publications()).entries).toEqual([]);
  });
});

describe('session notice groups in the public conversation', () => {
  const group = (minute: number) => ({
    id: `neo-session-notices:${minute}`,
    at: Date.parse(at) + minute * 60_000,
    line: 'Codex · Research finished',
    notices: [
      {
        key: `codex-desktop::t${minute}`,
        ref: { adapter: 'codex-desktop', id: `t${minute}` },
        title: 'Research',
        kind: 'finished' as const,
        at: Date.parse(at) + minute * 60_000,
      },
    ],
  });
  const later = (sequence: number, minute: number) => ({
    ...ask(sequence),
    createdAt: new Date(Date.parse(at) + minute * 60_000).toISOString(),
  });

  it('places each group between the messages around it by time', () => {
    const conversation = projectNeoPublicConversation(
      root,
      asks([later(1, 0), later(2, 10)]),
      publications([]),
      [group(5)]
    );
    expect(conversation.entries.map((entry) => entry.kind)).toEqual(['ask', 'notices', 'ask']);
  });

  it('holds back groups older than a partly loaded page until earlier messages load', () => {
    const page = { ...asks([later(5, 10), later(6, 20)]), hasEarlier: true };
    const conversation = projectNeoPublicConversation(root, page, publications([]), [
      group(5),
      group(15),
    ]);
    expect(
      conversation.entries.flatMap((entry) => (entry.kind === 'notices' ? [entry.group.id] : []))
    ).toEqual(['neo-session-notices:15']);
  });
});
