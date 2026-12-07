import { describe, expect, test } from 'bun:test';
import { NEO_OTHER_TOPIC } from '@hyperneo/shared/types/neo-ask';
import { neoMatterTopic, type NeoMatterTopicFacts } from '../../../../src/lib/neo/matter-topic.ts';

const machine = 'm';
const work = (id: string, adapter = 'claude-code') => `work:${machine}\u0000${adapter}\u0000${id}`;
const projects = new Map([
  ['p', { id: 'p', title: 'Shop' }],
  ['q', { id: 'q', title: 'Shop' }],
  ['old', { id: 'p', title: 'Shop' }],
  ['inbox', { id: 'inbox', title: 'Inbox' }],
]);
const aliases = new Map([
  [work('s1'), 'p'],
  [work('s2'), 'q'],
  [work('s3'), 'old'],
  [work('h1', 'hyperneo'), 'q'],
  [work('neo:10000000-0000-4000-8000-000000000001', 'hyperneo'), 'p'],
  [`folder:${machine}\u0000/code/shop`, 'p'],
]);
const ask = (patch: Partial<NeoMatterTopicFacts['matter']> = {}) => ({
  projectId: null,
  parentId: null,
  topic: null,
  ...patch,
});
const sent = (id: string) => ({
  ref: { adapter: 'claude-code', id },
  place: null,
  requestFrom: null,
});
const facts = (patch: Partial<NeoMatterTopicFacts>): NeoMatterTopicFacts => ({
  matter: ask(),
  todos: [],
  parent: null,
  machine,
  aliases,
  projects,
  ...patch,
});
const other = { topic: NEO_OTHER_TOPIC, topicKey: `pick:${NEO_OTHER_TOPIC}` };

describe('neoMatterTopic', () => {
  test("an ask whose todo runs in a project's session takes that project over Neo's pick", () => {
    expect(neoMatterTopic(facts({ matter: ask({ topic: 'X' }), todos: [sent('s1')] }))).toEqual({
      topic: 'Shop',
      topicKey: 'p',
      topicSource: 'project',
    });
  });

  test('two asks in one project with different picks share a topic, through merges and start places', () => {
    const start = {
      ref: null,
      place: { machine, folder: '/code/shop', name: 'shop' },
      requestFrom: null,
    };
    expect(neoMatterTopic(facts({ matter: ask({ topic: 'A' }), todos: [start] }))).toEqual(
      neoMatterTopic(facts({ matter: ask({ topic: 'B' }), todos: [sent('s3')] }))
    );
  });

  test('the project with the most todos wins, and the earliest todo breaks a tie', () => {
    expect(neoMatterTopic(facts({ todos: [sent('s2'), sent('s1'), sent('s1')] })).topicKey).toBe(
      'p'
    );
    expect(neoMatterTopic(facts({ todos: [sent('s2'), sent('s1')] })).topicKey).toBe('q');
  });

  test("a request from a project's session takes that project", () => {
    const request = (from: string) => ({ ref: null, place: null, requestFrom: from });
    expect(neoMatterTopic(facts({ todos: [request('claude-code:s1')] }))).toEqual({
      topic: 'Shop',
      topicKey: 'p',
      topicSource: 'project',
    });
    expect(neoMatterTopic(facts({ todos: [request('h1')] })).topicKey).toBe('q');
    expect(
      neoMatterTopic(facts({ todos: [request('neo:10000000-0000-4000-8000-000000000001')] }))
        .topicKey
    ).toBe('p');
  });

  test("a request from a session with no project, or on another daemon, keeps Neo's pick", () => {
    const request = (from: string) => ({
      matter: ask({ topic: 'Kids' }),
      todos: [{ ref: null, place: null, requestFrom: from }],
    });
    expect(neoMatterTopic(facts(request('claude-code:lonely'))).topicKey).toBe('pick:kids');
    expect(neoMatterTopic(facts(request('daemon:d2::s1'))).topicKey).toBe('pick:kids');
  });

  test("a follow-up takes its parent's project or stored pick", () => {
    const child = ask({ parentId: 'parent' });
    expect(
      neoMatterTopic(facts({ matter: child, parent: { matter: ask(), todos: [sent('s1')] } }))
        .topicKey
    ).toBe('p');
    expect(
      neoMatterTopic(
        facts({ matter: child, parent: { matter: ask({ topic: 'Home' }), todos: [] } })
      )
    ).toEqual({ topic: 'Home', topicKey: 'pick:home' });
  });

  test('a follow-up whose parent has no topic falls to the other topic: one step only', () => {
    expect(
      neoMatterTopic(
        facts({
          matter: ask({ parentId: 'b' }),
          parent: { matter: ask({ parentId: 'a' }), todos: [] },
        })
      )
    ).toEqual(other);
  });

  test('two projects with the same title stay two topics', () => {
    const p = neoMatterTopic(facts({ todos: [sent('s1')] }));
    const q = neoMatterTopic(facts({ todos: [sent('s2')] }));
    expect([p.topic, q.topic]).toEqual(['Shop', 'Shop']);
    expect(p.topicKey).not.toBe(q.topicKey);
  });

  test('picks that differ only in case or spacing share one key and keep their label', () => {
    expect(neoMatterTopic(facts({ matter: ask({ topic: 'kids' }) }))).toEqual({
      topic: 'kids',
      topicKey: 'pick:kids',
    });
    expect(neoMatterTopic(facts({ matter: ask({ topic: ' Ki ds' }) })).topicKey).toBe('pick:kids');
  });

  test("an ask with its own project and no todos takes the project's title", () => {
    expect(neoMatterTopic(facts({ matter: ask({ projectId: 'q', topic: 'X' }) }))).toEqual({
      topic: 'Shop',
      topicKey: 'q',
      topicSource: 'project',
    });
    expect(
      neoMatterTopic(facts({ matter: ask({ projectId: 'inbox', topic: 'X' }) })).topicKey
    ).toBe('pick:x');
  });

  test('an ask with nothing and one picked as the other topic share the other-topic key', () => {
    expect(neoMatterTopic(facts({}))).toEqual(other);
    expect(neoMatterTopic(facts({ matter: ask({ topic: NEO_OTHER_TOPIC }) }))).toEqual(other);
  });
});
