import { describe, expect, test } from 'bun:test';
import type { NeoAsk, NeoAskEntry, NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import {
  projectNeoMatterEntries,
  summarizeNeoMatterEntry,
} from '../../../../src/lib/neo/matter-entries.ts';
import {
  presentNeoQuestionMedia,
  presentNeoTodoMedia,
} from '../../../../src/lib/neo/card-media.ts';

const shot = '/tmp/shots/after.png';
const todo = (patch: Partial<NeoTodo>) =>
  ({
    id: 't',
    askId: 'a',
    title: 'T',
    doneWhen: 'Done',
    state: 'done',
    instruction: null,
    report: null,
    evidence: null,
    reason: null,
    blockedReason: null,
    nextAction: null,
    named: null,
    check: null,
    ...patch,
  }) as NeoTodo;
const question = (patch: Partial<NeoQuestion>) =>
  ({
    id: 'q',
    askId: 'a',
    text: 'Ok?',
    state: 'open',
    document: null,
    ...patch,
  }) as NeoQuestion & { askId: string };

describe('presentNeoQuestionMedia', () => {
  test('lists a path in the text and the document and replaces it in display', () => {
    const card = presentNeoQuestionMedia(
      question({ text: `See ${shot} first`, document: `![After](${shot})` })
    );
    expect(card.media?.map((m) => m.id)).toEqual([`ref:${shot}`]);
    expect(card.display?.text).toBe('See Image 1 first');
    expect(card.text).toBe(`See ${shot} first`);
  });

  test('adds nothing to a card without media', () => {
    expect(presentNeoQuestionMedia(question({}))).toEqual(question({}));
  });

  test('lists a saved image attachment', () => {
    const artifacts = [
      {
        daemonId: 'd',
        artifactId: 'art-1',
        title: 'a.png',
        kind: 'image',
        byteLength: 9,
      },
    ] as const;
    const card = presentNeoQuestionMedia(question({ artifacts }));
    expect(card.media?.map((m) => m.id)).toEqual(['saved:art-1']);
  });
});

describe('presentNeoTodoMedia', () => {
  test('reads the report and evidence of a full todo', () => {
    const full = presentNeoTodoMedia(todo({ report: `shot ${shot}`, evidence: 'none' }));
    expect(full.media?.map((m) => m.id)).toEqual([`ref:${shot}`]);
    expect(full.display?.report).toBe('shot Image 1');
  });
});

describe('matter entries', () => {
  const matter = { id: 'a', status: 'open' } as NeoAsk;
  const entries = () =>
    projectNeoMatterEntries(
      [matter],
      {
        todos: [todo({ report: `shot ${shot}`, doneWhen: 'Done' })],
        questions: [question({ text: `Look ${shot}` })],
        links: new Map(),
      },
      []
    );

  test('project media on questions and todos', () => {
    const [entry] = entries();
    expect(entry.questions[0].media?.length).toBe(1);
    expect(entry.todos[0].media?.length).toBe(1);
  });

  test('a summary keeps media from visible fields only', () => {
    const summary: NeoAskEntry = summarizeNeoMatterEntry(entries()[0]);
    expect(summary.questions[0].media?.length).toBe(1);
    expect(summary.todos[0].media).toBeUndefined();
    expect(summary.todos[0].display).toBeUndefined();
    expect(JSON.stringify(summary.todos[0])).not.toContain(shot);
  });
});
