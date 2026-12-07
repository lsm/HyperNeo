import { describe, expect, test } from 'bun:test';
import type { NeoAsk, NeoTopicLabel } from '@hyperneo/shared/types/neo-ask';
import {
  admitNeoFrontModel,
  admitNeoOpenProject,
  neoMatterHistoryPage,
  neoPackReadResult,
  neoSessionLinkResult,
} from '../../../../src/lib/neo/operations.ts';

describe('admitNeoOpenProject', () => {
  test.each([
    [true, { value: true }],
    [false, { reason: { ok: false, reason: 'Project not found.' } }],
  ] as const)('project available: %s', (available, expected) => {
    expect(admitNeoOpenProject(available)).toEqual(expected);
  });
});

describe('admitNeoFrontModel', () => {
  test.each([
    [true, true, { value: true }],
    [true, false, { reason: { ok: false, reason: 'front_model_required' } }],
    [false, true, { value: false }],
    [false, false, { value: false }],
  ] as const)('enabled: %s, has model: %s', (enabled, hasModel, expected) => {
    expect(admitNeoFrontModel({ enabled }, hasModel)).toEqual(expected);
  });
});

describe('neoPackReadResult', () => {
  const pack = { id: 'sample', describe: 'An example pack' };
  test.each([
    {
      facts: null,
      expected: { ok: false, reason: 'pack_not_found: no pack "sample" is installed.' },
    },
    {
      facts: { ...pack, instructions: null },
      expected: {
        ok: false,
        reason: 'pack_without_instructions: "sample" carries no instructions to read.',
      },
    },
    {
      facts: { ...pack, instructions: 'Example instructions.' },
      expected: { ok: true, pack, instructions: 'Example instructions.' },
    },
    {
      facts: { ...pack, instructions: '' },
      expected: { ok: true, pack, instructions: '' },
    },
  ])('returns $expected for $facts', ({ facts, expected }) => {
    expect(neoPackReadResult({ id: 'sample' }, facts)).toEqual(expected);
  });
});

describe('neoSessionLinkResult', () => {
  const source = {
    id: 'session',
    adapter: 'hyperneo',
    provider: 'hyperneo',
    name: null,
    label: 'HyperNeo',
    link: '/session/session',
  };
  test.each([
    [source, source],
    [
      { ...source, link: null },
      { ...source, link: null },
    ],
    [null, { ok: false, reason: 'session_unavailable' }],
  ] as const)('returns the link result for %j', (found, expected) => {
    expect(neoSessionLinkResult(found)).toEqual(expected);
  });
});

describe('neoMatterHistoryPage', () => {
  test.each([
    [0, 0, null],
    [1, 1, null],
    [20, 20, null],
    [21, 20, { updatedAt: 2, id: 'ask-20' }],
  ] as const)('returns the page and cursor for %d asks', (count, shown, nextCursor) => {
    const asks = Array.from({ length: count }, (_, index): NeoAsk & NeoTopicLabel => ({
      id: `ask-${index + 1}`,
      projectId: null,
      parentId: null,
      sessionId: 'session',
      originMessageId: null,
      title: 'Ask',
      topic: 'Follow-up',
      topicKey: 'follow-up',
      request: 'Request',
      status: 'open',
      outcome: null,
      createdAt: 1,
      updatedAt: count - index,
      settledAt: null,
    }));
    const page = neoMatterHistoryPage({ matters: asks });
    expect(page.entries).toEqual(asks.slice(0, shown));
    expect(page.nextCursor).toEqual(nextCursor);
  });
});
