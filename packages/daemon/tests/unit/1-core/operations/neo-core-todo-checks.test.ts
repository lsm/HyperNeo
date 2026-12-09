import { afterEach, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createCoreTodoPack,
  neoCardWaitResult,
  neoLinkExists,
} from '../../../../src/lib/neo/core-todo-checks.ts';
import { planNeoTodoDependencies } from '../../../../src/lib/neo/todo-dependencies.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { ArtifactFileRepository } from '../../../../src/storage/repositories/artifact-file-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const closing: (() => void)[] = [];
afterEach(() => {
  for (const close of closing.splice(0).reverse()) close();
});
function fixture() {
  const db = new Database(':memory:');
  closing.push(() => db.close());
  runMigrations(db, () => {});
  createTables(db);
  const store = new NeoAskTodoRepository(db);
  store.openMatter({
    id: 'ask',
    sessionId: 'neo',
    projectId: null,
    originMessageId: null,
    title: 'Verify result',
    request: 'Verify',
    createdAt: 1,
  });
  const todo = store.addTodo(
    'todo',
    'ask',
    { title: 'Verify', doneWhen: 'Observed', instruction: null, named: null, check: null },
    1
  );
  const linkExists = mock(async (_url: string): Promise<boolean | null> => false);
  const pack = createCoreTodoPack(db, linkExists);
  const checked = (kind: string, params: Record<string, unknown>) => ({
    ...todo,
    check: { pack: 'core', kind, params },
  });
  return { db, store, pack, linkExists, checked };
}

test('evidence waits for a regular file, or a registered artifact in this work context', async () => {
  const { db, pack, checked } = fixture();
  const dir = mkdtempSync(join(tmpdir(), 'neo-check-'));
  closing.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'result.txt');
  const todo = checked('evidence', { path });
  expect(await pack.todos!.check(todo)).toEqual({ done: false, evidence: null });
  writeFileSync(path, 'Result');
  expect(await pack.todos!.check(todo)).toEqual({ done: true, evidence: `File ${path} exists.` });
  expect(await pack.todos!.check(checked('evidence', { path: dir }))).toEqual({
    done: false,
    evidence: null,
  });
  const artifactTodo = checked('evidence', { artifact: 'snapshot' });
  expect(await pack.todos!.check(artifactTodo)).toEqual({ done: false, evidence: null });
  const artifacts = new ArtifactFileRepository(db);
  artifacts.save(
    { kind: 'ask', id: 'ask' },
    'request',
    'fingerprint',
    'a'.repeat(64),
    {
      daemonId: artifacts.daemonId,
      artifactId: 'snapshot',
      title: 'Result',
      kind: 'text',
      byteLength: 6,
    },
    '{}',
    path
  );
  expect(await pack.todos!.check(artifactTodo)).toMatchObject({ done: true });
  expect(await pack.todos!.check({ ...artifactTodo, askId: 'foreign' })).toEqual({
    done: false,
    evidence: null,
  });
  const facts = await pack.readFacts!(todo);
  rmSync(path);
  expect(pack.judge!(todo, facts)).toMatchObject({ state: 'done' });
  expect(await pack.todos!.check(todo)).toEqual({ done: false, evidence: null });
});

test('evidence url asks the link resolver and passes when the link exists', async () => {
  const { pack, linkExists, checked } = fixture();
  const url = 'https://github.com/owner/repo/pull/7#pullrequestreview-9';
  const todo = checked('evidence', { url });
  expect(await pack.todos!.check(todo)).toEqual({ done: false, evidence: null });
  expect(linkExists).toHaveBeenCalledWith(url);
  linkExists.mockImplementation(async () => true);
  expect(await pack.todos!.check(todo)).toEqual({ done: true, evidence: `Link ${url} exists.` });
  expect(
    pack.todos!.refuse!({
      check: { pack: 'core', kind: 'evidence', params: { url: 'not a link' } },
      instruction: null,
    })
  ).toStartWith('invalid_core_check:');
  expect(
    pack.todos!.refuse!({
      check: { pack: 'core', kind: 'deployed', params: { repo: 'a/b', sha: 'a'.repeat(40) } },
      instruction: null,
    })
  ).toStartWith('invalid_core_check:');
});

test('a link no installed pack can check fails instead of fetching it', async () => {
  const known = { linkExists: async (url: string) => (url.includes('known') ? true : null) };
  const exists = neoLinkExists(() => [known as never]);
  expect(await exists('https://example.invalid/known')).toBe(true);
  expect(await exists('https://example.invalid/other')).toBeNull();
  const { pack, linkExists, checked } = fixture();
  linkExists.mockImplementation(async () => null);
  const todo = checked('evidence', { url: 'https://example.invalid/other' });
  const result = await pack.todos!.check(todo);
  expect(result).toMatchObject({
    done: false,
    failed: expect.stringContaining('link_unsupported:'),
  });
  expect(pack.judge!(todo, result)).toMatchObject({ state: 'failed' });
  expect(
    pack.todos!.refuse!({
      check: { pack: 'core', kind: 'evidence', params: { url: 'http://example.com/x' } },
      instruction: null,
    })
  ).toStartWith('invalid_core_check:');
});

test.each([
  { kind: 'yesno' as const, answer: 'no', via: 'button' as const, done: true },
  { kind: 'yesno' as const, answer: 'no', via: 'chat' as const, done: true },
  { kind: 'choice' as const, answer: [], via: 'button' as const, done: false },
  { kind: 'reply' as const, answer: '', via: 'chat' as const, done: false },
  { kind: 'reply' as const, answer: 'no', via: 'chat' as const, done: true },
  { kind: 'choice' as const, answer: ['Keep everything'], via: 'button' as const, done: true },
])(
  'human confirmation follows $kind answer semantics ($answer)',
  async ({ kind, answer, via, done }) => {
    const { store, pack, checked } = fixture();
    const card = store.askQuestion(
      'card',
      'ask',
      {
        text: 'Make a synthetic decision',
        kind,
        options: kind === 'choice' ? ['Keep everything', 'Proceed'] : null,
        multiple: false,
        noLabel: 'No',
        yesLabel: 'Yes',
      },
      1
    );
    const todo = checked('human_confirmed', { questionId: card.id });
    expect(await pack.todos!.check(todo)).toMatchObject({ done: false });
    store.answerQuestion(card, typeof answer === 'string' ? answer : [...answer], via, 2);
    expect(await pack.todos!.check(todo)).toMatchObject({ done });
    expect(await pack.todos!.check({ ...todo, askId: 'foreign' })).toMatchObject({ done: false });
  }
);

test('core checks reject malformed inputs and derive their completion sentence', () => {
  const { pack, checked } = fixture();
  for (const todo of [
    checked('typo', {}),
    checked('human_confirmed', {}),
    checked('evidence', { path: 'relative' }),
    checked('evidence', { artifact: 'id', path: '/file' }),
  ]) {
    expect(pack.todos!.refuse!(todo)).toContain('invalid_core_check');
    expect(pack.todos!.doneWhen!(todo.check)).toBeNull();
  }
  const todo = checked('human_confirmed', { questionId: 'card' });
  expect(pack.todos!.refuse!(todo)).toBeNull();
  expect(pack.todos!.doneWhen!(todo.check)).toBe('The human answers card card.');
});

test('new evidence guidance names absolute paths while stored artifact checks still project', () => {
  const { pack, checked } = fixture();
  const invalid = pack.todos!.refuse!(checked('evidence', { path: 'relative' }));
  expect(invalid).toContain('evidence {path: absolute file path}');
  expect(invalid).not.toContain('evidence {artifact}');
  expect(pack.todos!.refuse!(checked('evidence', { path: '/synthetic/result.md' }))).toBeNull();
  expect(pack.todos!.doneWhen!(checked('evidence', { artifact: 'legacy' }).check)).toBe(
    'Registered artifact legacy exists.'
  );
});

test('new artifact evidence is refused while an unchanged stored check remains editable', () => {
  const { pack, checked } = fixture();
  const legacy = checked('evidence', { artifact: 'legacy' });
  expect(pack.todos!.refuse!({ check: legacy.check, instruction: null })).toEqual(
    expect.stringContaining('evidence {path: absolute file path}')
  );
  expect(pack.todos!.refuse!(legacy, [legacy])).toBeNull();
  expect(pack.todos!.refuse!(checked('evidence', { artifact: 'different' }), [legacy])).toContain(
    'invalid_core_check'
  );
  expect(
    pack.todos!.refuse!(legacy, [checked('evidence', { path: '/synthetic/current.md' })])
  ).toContain('invalid_core_check');
});

test('todo_done waits until the named todo is done and fails once it is removed', async () => {
  const { db, store, pack } = fixture();
  const wait = pack.todos!.wait!;
  const until = (todoId: string) => ({ pack: 'core', kind: 'todo_done', params: { todoId } });
  store.addTodo(
    'design',
    'ask',
    { title: 'Design', doneWhen: 'Merged', instruction: null, named: null, check: null },
    1
  );
  expect(wait.accepts(until('design'), 'todo')).toBe(true);
  expect(wait.accepts(until('missing'), 'todo')).toBe(false);
  expect(wait.accepts({ pack: 'core', kind: 'todo_done', params: {} }, 'todo')).toBe(false);
  expect(wait.accepts(until('todo'), 'todo')).toBe(false);
  db.prepare(`UPDATE neo_todos SET depends_on = '["todo"]' WHERE id = 'design'`).run();
  expect(wait.accepts(until('design'), 'todo')).toBe(false);
  db.prepare('UPDATE neo_todos SET depends_on = NULL WHERE id = ?').run('design');
  expect(await wait.read(until('design'), 'todo')).toBe('pending');
  db.prepare("UPDATE neo_todos SET state = 'done' WHERE id = 'design'").run();
  expect(await wait.read(until('design'), 'todo')).toEqual({
    url: 'todo design',
    merged: true,
    event: 'is done',
  });
  db.prepare("UPDATE neo_todos SET state = 'removed' WHERE id = 'design'").run();
  expect(wait.accepts(until('design'), 'todo')).toBe(false);
  expect(await wait.read(until('design'), 'todo')).toEqual({
    url: 'todo design',
    merged: false,
    reason: 'was removed',
  });
});

test('a todo_done wait fails once its target waits back on the waiter, and after edits see wait edges', async () => {
  const { db, store, pack } = fixture();
  const wait = pack.todos!.wait!;
  const until = { pack: 'core', kind: 'todo_done', params: { todoId: 'todo' } };
  store.addTodo(
    'design',
    'ask',
    { title: 'Design', doneWhen: 'Merged', instruction: null, named: null, check: null },
    1
  );
  expect(await wait.read(until, 'design')).toBe('pending');
  db.prepare(`UPDATE neo_todos SET depends_on = '["design"]' WHERE id = 'todo'`).run();
  expect(await wait.read(until, 'design')).toEqual({
    url: 'todo todo',
    merged: false,
    reason: 'waits for this todo in turn',
  });
  const waiting = { ...store.getTodo('design')!, wait: { since: 1, until } };
  const family = [store.getTodo('todo')!, waiting].map((todo) => ({ ...todo, dependsOn: null }));
  expect(planNeoTodoDependencies(family, 'todo', ['design'])).toBe('dependency_cycle');
  expect(planNeoTodoDependencies(family.slice(0, 1), 'todo', [])).toEqual([]);
});

test('card_answered waits on an open card of the matter until the human answers it', async () => {
  const { store, pack } = fixture();
  const wait = pack.todos!.wait!;
  const until = (questionId: string) => ({
    pack: 'core',
    kind: 'card_answered',
    params: { questionId },
  });
  const draft = {
    text: 'Which region?',
    kind: 'reply' as const,
    options: null,
    multiple: false,
    noLabel: null,
    yesLabel: null,
  };
  const card = store.askQuestion('card', 'ask', draft, 1);
  expect(wait.accepts(until('card'), 'todo')).toBe(true);
  expect(wait.accepts(until('missing'), 'todo')).toBe(true);
  expect(wait.accepts({ pack: 'core', kind: 'card_answered', params: {} }, 'todo')).toBe(false);
  expect(await wait.read(until('missing'), 'todo')).toEqual({
    url: 'card missing',
    merged: false,
    reason: 'is not a card of this matter',
  });
  expect(await wait.read(until('card'), 'todo')).toBe('pending');
  store.answerQuestion(card, 'West', 'chat', 2);
  expect(await wait.read(until('card'), 'todo')).toEqual({
    url: 'card card',
    merged: true,
    event: 'was answered',
  });
});

test('a card wait ends without an answer once the card is withdrawn', () => {
  expect(neoCardWaitResult({ askId: 'a', state: 'retired' }, 'a', 'q')).toEqual({
    url: 'card q',
    merged: false,
    reason: 'was withdrawn without an answer',
  });
  expect(neoCardWaitResult(null, 'a', 'q')).toMatchObject({ merged: false });
  expect(neoCardWaitResult({ askId: 'other', state: 'open' }, 'a', 'q')).toEqual({
    url: 'card q',
    merged: false,
    reason: 'is not a card of this matter',
  });
});
