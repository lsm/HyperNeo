import type { NeoDesktopApp } from '@hyperneo/shared/types/neo-ask';
import { describe, expect, test } from 'vitest';
import {
  NEO_DESKTOP_SITE,
  SITE_LISTED,
  SITE_WITH_ACTION,
  withAddedSite,
} from '../../../../src/lib/desktop/app-scope.ts';
import { isNeoButtonOnlyCard } from '../../../../src/lib/neo/button-only-card.ts';
import {
  createNeoWorkerQuestionWriter,
  stageNeoWorkerQuestion,
} from '../../../../src/lib/neo/question-operations.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const chrome: NeoDesktopApp = {
  bundleId: 'com.google.Chrome',
  name: 'Google Chrome',
  sites: ['https://shop.example'],
};
const notes: NeoDesktopApp = { bundleId: 'com.apple.Notes', name: 'Notes' };
const site = { app: 'com.google.chrome', site: 'https://pay.example' };
const ref = { adapter: 'hyperneo', id: 'worker' };
const report = {
  todoId: 'todo',
  kind: 'question',
  title: 'Pay on the card company page',
  options: ['Approve', "Don't approve"],
  language: 'en',
  report: 'The card form lives on pay.example.',
  site,
};

function setup(apps: NeoDesktopApp[] = [chrome, notes], own?: NeoDesktopApp[]) {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const store = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  store.openMatter({
    id: 'ask',
    sessionId: 'neo',
    projectId: null,
    originMessageId: null,
    title: 'Order',
    request: 'Order',
    desktopApps: apps,
    createdAt: 1,
  });
  const todo = store.addTodo(
    'todo',
    'ask',
    {
      title: 'Order',
      doneWhen: 'Done',
      check: null,
      instruction: null,
      named: null,
      desktopScope: own,
    },
    1
  );
  sessions.bind(todo.id, ref, 2);
  store.updateTodo(todo, { state: 'doing', startedAt: 2 }, 2);
  const write = createNeoWorkerQuestionWriter(
    store,
    sessions,
    () => 'en',
    async (source) => ({
      ...source,
      name: 'W',
      label: 'W',
      provider: 'Test',
      link: null,
    })
  );
  return { store, sessions, write };
}

const noRead = async () => 'no window read';
const noStage = () => {};

describe('withAddedSite', () => {
  test('adds the origin to the named browser only', () => {
    expect(withAddedSite([chrome, notes], site)).toEqual({
      value: [{ ...chrome, sites: ['https://shop.example', 'https://pay.example'] }, notes],
    });
    expect(withAddedSite([{ ...chrome, sites: undefined }], site)).toEqual({
      value: [{ ...chrome, sites: ['https://pay.example'] }],
    });
  });

  test('refuses a browser the matter does not list, an app that is no browser and a listed site', () => {
    expect(withAddedSite([notes], site)).toHaveProperty('reason');
    expect(withAddedSite([notes], { ...site, app: notes.bundleId })).toHaveProperty('reason');
    expect(withAddedSite([chrome], { ...site, site: 'https://shop.example' })).toEqual({
      reason: SITE_LISTED,
    });
  });
});

describe('withAddedSite for a todo that lists the browser itself', () => {
  const own = [{ ...chrome, sites: undefined, seen: 'all' as const }];

  test('records the browser without its consent marker', () => {
    expect(withAddedSite([notes], site, own)).toEqual({
      value: [notes, { bundleId: chrome.bundleId, name: chrome.name, sites: [site.site] }],
    });
  });

  test('still refuses an app that is no browser', () => {
    expect(withAddedSite([], { ...site, app: notes.bundleId }, [notes])).toHaveProperty('reason');
  });
});

describe('stageNeoWorkerQuestion', () => {
  test('stages a site card for a browser the matter lists', async () => {
    const { store, sessions } = setup();
    expect(
      await stageNeoWorkerQuestion(store, sessions, ref, report, 'en', noRead, noStage)
    ).toEqual({
      ok: true,
    });
    expect(sessions.readNudge('todo')?.workerQuestion).toMatchObject({ site });
  });

  test('refuses a site card the answer could not apply', async () => {
    const { store, sessions } = setup([notes]);
    expect(
      await stageNeoWorkerQuestion(store, sessions, ref, report, 'en', noRead, noStage)
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('site_needs_browser'),
    });
    const listed = setup();
    expect(
      await stageNeoWorkerQuestion(
        listed.store,
        listed.sessions,
        ref,
        {
          ...report,
          site: { ...site, site: 'https://shop.example' },
        },
        'en',
        noRead,
        noStage
      )
    ).toEqual({ ok: false, reason: SITE_LISTED });
  });

  test('stages a site card for a browser only the todo lists', async () => {
    const { store, sessions } = setup([notes], [{ ...chrome, sites: undefined, seen: 'all' }]);
    expect(
      await stageNeoWorkerQuestion(store, sessions, ref, report, 'en', noRead, noStage)
    ).toEqual({ ok: true });
  });

  test('refuses an action and a site in one report with a reason that names the fix', async () => {
    const { store, sessions } = setup();
    const action = {
      kind: 'account',
      app: 'com.google.Chrome',
      summary: 'Save the change',
      call: {
        tool: 'click',
        args: { pid: 42, window_id: 7, element_token: 's00000005:9', ui_tree_revision: 5 },
      },
    };
    expect(
      await stageNeoWorkerQuestion(
        store,
        sessions,
        ref,
        { ...report, action },
        'en',
        noRead,
        noStage
      )
    ).toEqual({ ok: false, reason: SITE_WITH_ACTION });
    sessions.bind('todo', { adapter: 'hyperneo', id: 'other' }, 3);
    expect(
      await stageNeoWorkerQuestion(
        store,
        sessions,
        ref,
        { ...report, action },
        'en',
        noRead,
        noStage
      )
    ).toEqual({
      ok: false,
      reason: 'report_assignment: choose a current todo assigned to this worker.',
    });
  });

  const snapshot = {
    window: 'Items',
    target: { role: 'AXButton', label: 'YES', at: [0, 0, 60, 20], scroll_path: [] },
    rows: [],
  };
  const press = (label: string) => ({
    ...report,
    site: undefined,
    title: `Press ${label}`,
    action: {
      kind: 'delete',
      app: 'com.google.Chrome',
      summary: `Press ${label}`,
      call: {
        tool: 'click',
        args: { pid: 42, window_id: 7, element_token: 's00000005:9', ui_tree_revision: 5 },
      },
    },
  });
  const plain = { ...report, site: undefined, title: 'Was YES approved?', options: ['Yes', 'No'] };

  test.each([
    ['an action', press('YES'), { action: { summary: 'Press YES' } }],
    ['a site', report, { site }],
  ])('keeps %s waiting for its card when a plain question follows', async (_, ask, kept) => {
    const { store, sessions } = setup();
    const told: string[] = [];
    const stage = (raw: unknown) =>
      stageNeoWorkerQuestion(
        store,
        sessions,
        ref,
        raw,
        'en',
        async () => ({ snapshot }),
        (_todo, question) => told.push(question.title)
      );
    expect(await stage(ask)).toEqual({ ok: true });
    expect(await stage(plain)).toEqual({
      ok: false,
      reason: expect.stringMatching(/^approval_waiting:/),
    });
    expect(sessions.readNudge('todo')?.workerQuestion).toMatchObject(kept);
    expect(told).toEqual([ask.title]);
  });

  test('lets a newer action replace the one waiting for its card', async () => {
    const { store, sessions } = setup();
    for (const label of ['DELETE', 'YES'])
      expect(
        await stageNeoWorkerQuestion(
          store,
          sessions,
          ref,
          press(label),
          'en',
          async () => ({ snapshot }),
          noStage
        )
      ).toEqual({ ok: true });
    expect(sessions.readNudge('todo')?.workerQuestion).toMatchObject({
      action: { summary: 'Press YES' },
    });
  });
});

describe('neo.question.answer on a site card', () => {
  async function siteCard() {
    const env = setup();
    const written = await env.write(ref, report);
    if (!written.ok) throw new Error(written.reason);
    return { ...env, card: written.question };
  }
  const chromeSites = (store: NeoAskTodoRepository) =>
    store.getMatter('ask')?.desktopApps?.find((app) => app.bundleId === chrome.bundleId)?.sites;

  test('shows the browser, the origin and the reason, and needs the button', async () => {
    const { store, card } = await siteCard();
    expect(card).toMatchObject({
      text: 'Add a site · Google Chrome\nhttps://pay.example\nPay on the card company page',
      options: ['Approve', "Don't approve"],
      cause: NEO_DESKTOP_SITE,
      subject: site,
      document: null,
    });
    expect(await isNeoButtonOnlyCard(card, store)).toBe(true);
  });

  test('adds the origin to the browser when the human presses Approve', async () => {
    const { store, card } = await siteCard();
    expect(store.answerQuestion(card, 'Approve', 'chat', 3)).toBeNull();
    expect(chromeSites(store)).toEqual(['https://shop.example']);
    expect(store.answerQuestion(card, 'Approve', 'button', 4)).toMatchObject({
      state: 'answered',
    });
    expect(chromeSites(store)).toEqual(['https://shop.example', 'https://pay.example']);
    expect(store.getMatter('ask')?.desktopApps?.[1]).toEqual(notes);
  });

  test('lists the todo browser with the origin on the matter when only the todo has it', async () => {
    const env = setup([notes], [{ ...chrome, sites: undefined, seen: 'all' }]);
    const written = await env.write(ref, report);
    if (!written.ok) throw new Error(written.reason);
    expect(env.store.answerQuestion(written.question, 'Approve', 'button', 4)).toMatchObject({
      state: 'answered',
    });
    expect(env.store.getMatter('ask')?.desktopApps).toEqual([
      notes,
      { bundleId: chrome.bundleId, name: chrome.name, sites: ['https://pay.example'] },
    ]);
  });

  test('leaves the sites alone on any other answer', async () => {
    const { store, card } = await siteCard();
    expect(store.answerQuestion(card, "Don't approve", 'button', 3)).toMatchObject({
      state: 'answered',
    });
    expect(chromeSites(store)).toEqual(['https://shop.example']);
  });
});
