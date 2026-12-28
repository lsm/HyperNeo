import { afterEach, describe, expect, test } from 'bun:test';
import { createServer, type IncomingMessage } from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  antigravityDesktopControlAvailable,
  readAntigravityDesktopEndpoint,
} from '../../../../src/lib/drivers/antigravity-desktop-channel';
import { createAntigravityDesktopControl } from '../../../../src/lib/drivers/antigravity-desktop-control';
import { createAntigravityDesktopDiscovery } from '../../../../src/lib/drivers/antigravity-desktop-discovery';
import { createDesktopAvailability } from '../../../../src/lib/drivers/desktop-app-connection';

const TOKEN = 'csrf-token-0123456789abcdef';
const ID = 'conversation-1';
const STARTED = 'conversation-new';
const DEFAULT_MODEL = 'MODEL_PLACEHOLDER_DEFAULT';
const cleanups: (() => Promise<void>)[] = [];
type Call = { method: string; token: unknown; body: Record<string, unknown> };
type Step = {
  type: string;
  status: string;
  userInput?: { userResponse: string; clientMessageId?: string };
  plannerResponse?: { response: string; modifiedResponse?: string };
  metadata?: { createdAt?: string; completedAt?: string };
};

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const user = (text: string, clientMessageId?: string): Step => ({
  type: 'CORTEX_STEP_TYPE_USER_INPUT',
  status: 'CORTEX_STEP_STATUS_DONE',
  userInput: { userResponse: text, ...(clientMessageId ? { clientMessageId } : {}) },
});
const error = (): Step => ({
  type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE',
  status: 'CORTEX_STEP_STATUS_DONE',
});
const reply = (status = 'CORTEX_STEP_STATUS_DONE'): Step => ({
  type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
  status,
});

const answer = (response: string, modifiedResponse?: string): Step => ({
  ...reply(),
  plannerResponse: { response, ...(modifiedResponse ? { modifiedResponse } : {}) },
});

async function app(
  options: {
    steps?: Step[];
    echo?: 'id' | 'text' | 'none';
    sendStatus?: number;
    mode?: number;
    run?: string;
    runAfterSend?: string;
    onCancel?: (steps: Step[]) => string;
    runsStatus?: number;
    startStatus?: number;
    annotateStatus?: number;
    keepAnnotations?: boolean;
    defaultModel?: string | null;
    uncatalogued?: boolean;
    catalog?: { id: string; title: string; updatedAt: number }[];
    archived?: string[];
    catalogTitle?: string;
  } = {}
) {
  const home = mkdtempSync(join(tmpdir(), 'antigravity-desktop-'));
  const calls: Call[] = [];
  const steps = options.steps ?? [user('hi'), reply()];
  let status = options.run ?? 'CASCADE_RUN_STATUS_IDLE';
  const annotations: Record<string, Record<string, unknown>> = { [ID]: {} };
  for (const id of options.archived ?? []) annotations[id] = { archived: true };
  let startedFolder: string | undefined;
  const server = createServer(async (request: IncomingMessage, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text) as Record<string, unknown>;
    const method = request.url!.split('/').at(-1)!;
    calls.push({ method, token: request.headers['x-codeium-csrf-token'], body });
    if (request.headers['x-codeium-csrf-token'] !== TOKEN) {
      response.writeHead(401).end('{"code":"unauthenticated"}');
      return;
    }
    if (method === 'SendUserCascadeMessage' && options.echo !== 'none') {
      const items = body.items as { text: string }[];
      const id = options.echo === 'text' ? undefined : (body.clientMessageId as string);
      steps.push(user(items[0].text, id));
      status = options.runAfterSend ?? status;
    }
    if (method === 'CancelCascadeInvocation' && options.onCancel) status = options.onCancel(steps);
    if (method === 'GetCascadeModelConfigData') {
      const model = options.defaultModel === undefined ? DEFAULT_MODEL : options.defaultModel;
      response
        .writeHead(200)
        .end(
          JSON.stringify(model ? { defaultOverrideModelConfig: { modelOrAlias: { model } } } : {})
        );
      return;
    }
    if (method === 'StartCascade' && !options.startStatus) {
      if (!body.source) {
        response.writeHead(400).end('{"code":"invalid_argument"}');
        return;
      }
      annotations[STARTED] = {};
      startedFolder = fileURLToPath((body.workspaceUris as string[])[0]);
      response.writeHead(200).end(JSON.stringify({ cascadeId: STARTED }));
      return;
    }
    if (method === 'UpdateConversationAnnotations' && !options.annotateStatus) {
      const known = annotations[body.cascadeId as string];
      if (!known) {
        response.writeHead(404).end('{"code":"not_found"}');
        return;
      }
      if (!options.keepAnnotations) Object.assign(known, body.annotations);
    }
    const summaries = Object.fromEntries(
      Object.entries(annotations).map(([id, annotated]) => [id, { status, annotations: annotated }])
    );
    response
      .writeHead(
        method === 'SendUserCascadeMessage'
          ? (options.sendStatus ?? 200)
          : method === 'GetAllCascadeTrajectories'
            ? (options.runsStatus ?? 200)
            : method === 'StartCascade'
              ? (options.startStatus ?? 200)
              : method === 'UpdateConversationAnnotations'
                ? (options.annotateStatus ?? 200)
                : 200,
        {
          'content-type': 'application/json',
        }
      )
      .end(
        JSON.stringify(
          method === 'GetCascadeTrajectorySteps'
            ? { steps: steps.slice(Number(body.stepOffset ?? 0)) }
            : method === 'GetAllCascadeTrajectories'
              ? { trajectorySummaries: summaries }
              : {}
        )
      );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const directory = join(home, '.gemini', 'antigravity', 'daemon');
  mkdirSync(directory, { recursive: true });
  const file = join(directory, `hub_${port}.json`);
  writeFileSync(file, JSON.stringify({ pid: process.pid, httpPort: port, csrfToken: TOKEN }));
  chmodSync(file, options.mode ?? 0o600);
  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  });
  const session = { id: ID, title: 'Probe', updatedAt: 1 };
  const find = async (id: string) =>
    id === ID
      ? session
      : id === STARTED && startedFolder && !options.uncatalogued
        ? {
            id,
            title: options.catalogTitle ?? String(annotations[STARTED].title ?? ''),
            folder: startedFolder,
            updatedAt: 2,
          }
        : undefined;
  const availability = createDesktopAvailability(() => antigravityDesktopControlAvailable(home));
  await availability.refresh();
  const adapter = createAntigravityDesktopDiscovery(
    async (query) => {
      if (!query.id) return (options.catalog ?? [session]).slice(0, query.limit);
      const found = await find(query.id);
      return found ? [found] : [];
    },
    'mini6',
    { homeDir: home, available: availability.read }
  );
  let clock = 0;
  const control = createAntigravityDesktopControl({
    homeDir: home,
    machine: 'mini6',
    find,
    summarize: (found) => ({
      ref: { adapter: 'antigravity-desktop', id: found.id },
      title: found.title,
      place: { machine: 'mini6', folder: found.folder, name: 'work' },
      status: 'done',
      lastActivityAt: found.updatedAt,
    }),
    now: () => clock,
    wait: async (ms) => {
      clock += ms;
    },
  });
  return {
    home,
    port,
    calls,
    steps,
    adapter,
    directory,
    annotations,
    control,
    clock: () => clock,
    refreshAvailability: availability.refresh,
    withdrawAdvertisement: async () => {
      rmSync(file);
      await availability.refresh();
    },
  };
}

const context = {} as never;

describe('readAntigravityDesktopEndpoint', () => {
  test('reads the private advertisement of the app listening on its port', async () => {
    const { home, port } = await app();
    expect(await readAntigravityDesktopEndpoint(home)).toEqual({
      pid: process.pid,
      httpPort: port,
      csrfToken: TOKEN,
    });
  });

  test('lets the daemon serve other work while it checks who owns the port', async () => {
    const { home, port } = await app();
    let served = false;
    setImmediate(() => {
      served = true;
    });
    expect(await readAntigravityDesktopEndpoint(home)).toMatchObject({ httpPort: port });
    expect(served).toBe(true);
  });

  test('ignores an advertisement others can read, or one whose port nobody owns', async () => {
    const shared = await app({ mode: 0o644 });
    expect(await readAntigravityDesktopEndpoint(shared.home)).toBeNull();
    const stale = await app();
    writeFileSync(
      join(stale.directory, `hub_${stale.port}.json`),
      JSON.stringify({ pid: 999_999, httpPort: stale.port, csrfToken: TOKEN })
    );
    expect(await readAntigravityDesktopEndpoint(stale.home)).toBeNull();
    await stale.refreshAvailability();
    expect(stale.adapter.capabilities).toEqual(['find']);
  });
});

describe('createAntigravityDesktopDiscovery send', () => {
  test('sends with the CSRF token and confirms the new user step', async () => {
    const { adapter, calls } = await app();
    expect(adapter.capabilities).toEqual([
      'find',
      'start',
      'rename',
      'send',
      'stop',
      'status',
      'turns',
      'archive',
    ]);
    const result = await adapter.send!({ adapter: 'antigravity-desktop', id: ID }, 'go', context);
    expect(result.ok && result.value.delivered).toBe(true);
    const sent = calls.find((call) => call.method === 'SendUserCascadeMessage')!;
    expect(sent.token).toBe(TOKEN);
    expect(sent.body).toMatchObject({ cascadeId: ID, items: [{ text: 'go' }] });
    expect(result.ok && result.value.receipt).toEqual({
      executionId: ID,
      inputId: sent.body.clientMessageId as string,
    });
  });

  test('confirms only by client id, not by matching text', async () => {
    const { home } = await app({ echo: 'text' });
    let clock = 0;
    const { send } = createAntigravityDesktopControl({
      homeDir: home,
      machine: 'mini6',
      find: async () => ({ id: ID, title: 'Probe', updatedAt: 1 }),
      summarize: () => ({}) as never,
      now: () => clock,
      wait: async (ms) => {
        clock += ms;
      },
    });
    const result = await send({ adapter: 'antigravity-desktop', id: ID }, 'go', context);
    expect(result).toMatchObject({ ok: true, value: { delivered: false, unconfirmed: true } });
    expect(clock).toBeGreaterThanOrEqual(5_000);
  });

  test('refuses a running conversation or a trailing error that may be retried', async () => {
    const running = await app({ run: 'CASCADE_RUN_STATUS_RUNNING' });
    const retrying = await app({ steps: [user('hi'), error()] });
    for (const { adapter, calls } of [running, retrying]) {
      expect(
        await adapter.send!({ adapter: 'antigravity-desktop', id: ID }, 'go', context)
      ).toMatchObject({ ok: false, reason: 'busy', notSent: true });
      expect(calls.some((call) => call.method === 'SendUserCascadeMessage')).toBe(false);
    }
  });

  test('refuses an unknown id or a missing app without sending', async () => {
    const busy = await app();
    expect(
      await busy.adapter.send!({ adapter: 'antigravity-desktop', id: 'other' }, 'go', context)
    ).toMatchObject({ ok: false, reason: 'not_found', notSent: true });
    expect(busy.calls.some((call) => call.method === 'SendUserCascadeMessage')).toBe(false);
    await busy.withdrawAdvertisement();
    expect(
      await busy.adapter.send!({ adapter: 'antigravity-desktop', id: ID }, 'go', context)
    ).toMatchObject({ ok: false, reason: 'unreachable', notSent: true });
    expect(busy.adapter.capabilities).toEqual(['find']);
  });

  test('reports a credential refusal as not sent, with the client id', async () => {
    const { adapter, calls } = await app({ sendStatus: 401 });
    const result = await adapter.send!({ adapter: 'antigravity-desktop', id: ID }, 'go', context);
    const sent = calls.find((call) => call.method === 'SendUserCascadeMessage')!;
    expect(result).toEqual({
      ok: false,
      reason: 'unreachable',
      detail: 'Antigravity Desktop refused the SendUserCascadeMessage credentials.',
      notSent: true,
      clientMessageId: sent.body.clientMessageId as string,
    });
  });

  for (const sendStatus of [403, 404, 500])
    test(`reports a ${sendStatus} after dispatch as unconfirmed with the receipt`, async () => {
      const { adapter, calls } = await app({ sendStatus, echo: 'none' });
      const result = await adapter.send!({ adapter: 'antigravity-desktop', id: ID }, 'go', context);
      const sent = calls.find((call) => call.method === 'SendUserCascadeMessage')!;
      expect(result).toEqual({
        ok: true,
        value: {
          delivered: false,
          unconfirmed: true,
          receipt: { executionId: ID, inputId: sent.body.clientMessageId as string },
        },
      });
    });

  test('holds later sends behind an unconfirmed one until its id appears or it expires', async () => {
    const { home, steps } = await app({ echo: 'none' });
    let clock = 0;
    const { send } = createAntigravityDesktopControl({
      homeDir: home,
      machine: 'mini6',
      find: async () => ({ id: ID, title: 'Probe', updatedAt: 1 }),
      summarize: () => ({}) as never,
      now: () => clock,
      wait: async (ms) => {
        clock += ms;
      },
    });
    const ref = { adapter: 'antigravity-desktop', id: ID };
    const first = await send(ref, 'one', context);
    expect(first).toMatchObject({ ok: true, value: { unconfirmed: true } });
    expect(await send(ref, 'two', context)).toMatchObject({
      ok: false,
      reason: 'busy',
      notSent: true,
    });
    steps.push(user('one', first.ok ? first.value.receipt?.inputId : undefined), reply());
    const second = await send(ref, 'two', context);
    expect(second).toMatchObject({ ok: true, value: { unconfirmed: true } });
    clock += 10 * 60_000;
    expect(await send(ref, 'three', context)).toMatchObject({ ok: true });
  });

  test('serializes concurrent sends to one conversation', async () => {
    const { adapter, calls } = await app({ runAfterSend: 'CASCADE_RUN_STATUS_RUNNING' });
    const ref = { adapter: 'antigravity-desktop', id: ID };
    const [first, second] = await Promise.all([
      adapter.send!(ref, 'one', context),
      adapter.send!(ref, 'two', context),
    ]);
    expect(first.ok && first.value.delivered).toBe(true);
    expect(second).toMatchObject({ ok: false, reason: 'busy', notSent: true });
    expect(calls.filter((call) => call.method === 'SendUserCascadeMessage')).toHaveLength(1);
  });
});

describe('createAntigravityDesktopDiscovery stop', () => {
  const RUNNING = 'CASCADE_RUN_STATUS_RUNNING';
  const IDLE = 'CASCADE_RUN_STATUS_IDLE';
  const ref = { adapter: 'antigravity-desktop', id: ID };
  const generating = () => [user('hi'), reply('CORTEX_STEP_STATUS_GENERATING')];
  const settle = (status: string) => (steps: Step[]) => {
    steps[steps.length - 1] = { ...steps[steps.length - 1], status };
    return IDLE;
  };
  const cancels = (calls: Call[]) =>
    calls.filter((call) => call.method === 'CancelCascadeInvocation');

  test('cancels the named generating reply and confirms it was canceled', async () => {
    const { adapter, calls } = await app({
      steps: generating(),
      run: RUNNING,
      onCancel: settle('CORTEX_STEP_STATUS_CANCELED'),
    });
    expect(await adapter.stop!(ref, context)).toEqual({ ok: true, value: { stopped: true } });
    expect(cancels(calls)).toMatchObject([{ token: TOKEN, body: { cascadeId: ID } }]);
  });

  test('reports a reply that finished on its own as not stopped', async () => {
    const { adapter } = await app({
      steps: generating(),
      run: RUNNING,
      onCancel: settle('CORTEX_STEP_STATUS_DONE'),
    });
    expect(await adapter.stop!(ref, context)).toEqual({ ok: true, value: { stopped: false } });
  });

  test('cancels nothing when it cannot name the running reply', async () => {
    for (const options of [
      { steps: generating(), run: IDLE },
      { steps: [user('hi'), reply(), user('next')], run: RUNNING },
      { steps: [user('hi'), error()], run: RUNNING },
      { steps: [user('hi'), reply()], run: RUNNING },
      {
        steps: [
          user('hi'),
          { type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'CORTEX_STEP_STATUS_GENERATING' },
        ],
        run: RUNNING,
      },
    ]) {
      const { adapter, calls } = await app(options);
      expect(await adapter.stop!(ref, context)).toMatchObject({
        ok: false,
        reason: 'unreachable',
        notSent: true,
      });
      expect(cancels(calls)).toHaveLength(0);
    }
  });

  test('passes on a failed run-state read instead of describing the conversation', async () => {
    const { adapter, calls } = await app({ steps: generating(), run: RUNNING, runsStatus: 500 });
    expect(await adapter.stop!(ref, context)).toEqual({
      ok: false,
      reason: 'unreachable',
      detail: 'Antigravity Desktop failed GetAllCascadeTrajectories (500).',
      notSent: true,
    });
    expect(cancels(calls)).toHaveLength(0);
  });

  test('never claims a stop when a newer turn appeared around the cancel', async () => {
    const { adapter } = await app({
      steps: generating(),
      run: RUNNING,
      onCancel: (steps) => {
        steps[1] = reply();
        steps.push(user('from the app'), reply('CORTEX_STEP_STATUS_CANCELED'));
        return IDLE;
      },
    });
    expect(await adapter.stop!(ref, context)).toMatchObject({
      ok: false,
      reason: 'unreachable',
      detail: expect.stringContaining('newer turn'),
    });
  });

  test('reports a turn still running after the wait as uncertain', async () => {
    const { home } = await app({ steps: generating(), run: RUNNING });
    let clock = 0;
    const { stop } = createAntigravityDesktopControl({
      homeDir: home,
      machine: 'mini6',
      find: async () => ({ id: ID, title: 'Probe', updatedAt: 1 }),
      summarize: () => ({}) as never,
      now: () => clock,
      wait: async (ms) => {
        clock += ms;
      },
    });
    const result = await stop(ref, context);
    expect(result).toMatchObject({ ok: false, reason: 'unreachable' });
    expect(result.ok || result.notSent).toBeFalsy();
    expect(clock).toBeGreaterThanOrEqual(5_000);
  });

  test('refuses an unknown id or a missing app without cancelling', async () => {
    const { adapter, calls, withdrawAdvertisement } = await app({
      steps: generating(),
      run: RUNNING,
    });
    expect(await adapter.stop!({ ...ref, id: 'other' }, context)).toMatchObject({
      ok: false,
      reason: 'not_found',
      notSent: true,
    });
    await withdrawAdvertisement();
    expect(await adapter.stop!(ref, context)).toMatchObject({
      ok: false,
      reason: 'unreachable',
      notSent: true,
    });
    expect(cancels(calls)).toHaveLength(0);
    expect(adapter.unsupportedCapabilities).toMatchObject({ stop: expect.any(String) });
  });
});

describe('createAntigravityDesktopDiscovery readTurns', () => {
  const tool = { type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'CORTEX_STEP_STATUS_DONE' };
  const system = { type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE', status: 'CORTEX_STEP_STATUS_DONE' };

  test('reads the saved user messages and replies in step order', async () => {
    const { adapter, calls } = await app({
      steps: [
        system,
        user('first'),
        tool,
        answer('draft', 'shown reply'),
        user('second'),
        error(),
        answer('retried reply'),
      ],
    });
    expect(await adapter.readTurns!(ID, undefined, 20, 0)).toEqual({
      availability: 'complete',
      turns: [
        {
          messageId: 'agd:1',
          role: 'user',
          at: 0,
          text: 'first',
          textOffset: 0,
          textComplete: true,
        },
        {
          messageId: 'agd:2',
          role: 'assistant',
          at: 0,
          text: 'shown reply',
          textOffset: 0,
          textComplete: true,
        },
        {
          messageId: 'agd:3',
          role: 'user',
          at: 0,
          text: 'second',
          textOffset: 0,
          textComplete: true,
        },
        {
          messageId: 'agd:4',
          role: 'assistant',
          at: 0,
          text: 'retried reply',
          textOffset: 0,
          textComplete: true,
        },
      ],
    });
    expect(calls.find((call) => call.method === 'GetCascadeTrajectorySteps')?.token).toBe(TOKEN);
  });

  test('reads the window around a message and pages back to the start', async () => {
    const { adapter } = await app({
      steps: [user('one'), answer('two'), user('three'), answer('four')],
    });
    const page = await adapter.readTurns!(ID, 'agd:3', 1, 0);
    expect(page?.turns.map((turn) => turn.text)).toEqual(['two', 'three']);
    expect(page?.availability).toBe('incomplete');
    const earlier = await adapter.readTurns!(ID, undefined, 20, 0, page?.nextCursor);
    expect(earlier).toMatchObject({ availability: 'complete', turns: [{ text: 'one' }] });
  });

  test('leaves sessions it does not own to other readers', async () => {
    const { adapter, calls } = await app();
    expect(await adapter.readTurns!('other', undefined, 20, 0)).toBeNull();
    expect(await adapter.readTurns!('../escape', undefined, 20, 0)).toBeNull();
    const broken = createAntigravityDesktopDiscovery(
      async () => {
        throw new Error('unable to open database file');
      },
      'mini6',
      { homeDir: tmpdir(), available: () => false }
    );
    expect(await broken.readTurns!(ID, undefined, 20, 0)).toBeNull();
    expect(calls).toHaveLength(0);
  });

  test('reports the reply unavailable while the app is closed', async () => {
    const { adapter, withdrawAdvertisement } = await app();
    await withdrawAdvertisement();
    expect(await adapter.readTurns!(ID, undefined, 20, 0)).toEqual({
      turns: [],
      availability: 'reply_unavailable',
    });
  });
});

describe('createAntigravityDesktopDiscovery turns and status', () => {
  const ref = { adapter: 'antigravity-desktop', id: ID };
  const tool = { type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'CORTEX_STEP_STATUS_DONE' };
  const at = (step: Step, createdAt: string, completedAt?: string): Step => ({
    ...step,
    metadata: { createdAt, ...(completedAt ? { completedAt } : {}) },
  });
  const t = (second: number) => `2026-11-28T10:00:${String(second).padStart(2, '0')}.123456Z`;
  const ms = (second: number) => Date.parse(t(second));
  const conversation = () => [
    at(user('first', 'input-1'), t(1)),
    at(answer('see https://example.test/a'), t(2), t(3)),
    at(user('second'), t(4)),
    tool,
    at(answer('step https://example.test/b'), t(5)),
    at(answer('done https://example.test/c'), t(6), t(7)),
    at(user('third', 'input-3'), t(8)),
    reply('CORTEX_STEP_STATUS_GENERATING'),
  ];

  test('lists finished turns oldest first and pages from the cursor', async () => {
    const { adapter, calls } = await app({
      steps: conversation(),
      run: 'CASCADE_RUN_STATUS_RUNNING',
    });
    expect(adapter.capabilities).toEqual([
      'find',
      'start',
      'rename',
      'send',
      'stop',
      'status',
      'turns',
      'archive',
    ]);
    const first = await adapter.turns!(ref);
    expect(first).toEqual({
      ok: true,
      value: {
        turns: [
          {
            id: 'step-0',
            startedAt: ms(1),
            endedAt: ms(3),
            ended: 'done',
            inputs: ['input-1'],
            urls: ['https://example.test/a'],
            finalUrls: ['https://example.test/a'],
            complete: true,
            cursor: '{"seq":0,"consumed":0}',
          },
          {
            id: 'step-2',
            startedAt: ms(4),
            endedAt: ms(7),
            ended: 'done',
            inputs: ['step-2'],
            urls: ['https://example.test/b', 'https://example.test/c'],
            finalUrls: ['https://example.test/c'],
            complete: true,
            cursor: '{"seq":2,"consumed":0}',
          },
        ],
      },
    });
    const next = await adapter.turns!(ref, '{"seq":0,"consumed":0}', 10);
    expect(next.ok && next.value.turns.map((turn) => turn.id)).toEqual(['step-2']);
    expect(calls.at(-2)?.body).toEqual({ cascadeId: ID, stepOffset: 1 });
    expect(await adapter.turns!(ref, '{"seq":2,"consumed":0}', 10)).toEqual({
      ok: true,
      value: { turns: [] },
    });
    expect(await adapter.turns!(ref, 'nope')).toMatchObject({ ok: false, reason: 'not_found' });
  });

  test('closes the last turn only once the app is idle without a pending retry', async () => {
    const stopped = await app({ steps: [user('go'), reply('CORTEX_STEP_STATUS_CANCELED')] });
    const turns = await stopped.adapter.turns!(ref);
    expect(turns.ok && turns.value.turns.map((turn) => turn.ended)).toEqual(['stopped']);
    expect(await stopped.adapter.status!(ref)).toMatchObject({
      ok: true,
      value: { status: 'stopped' },
    });
    const failed = await app({ steps: [user('go'), error()] });
    expect(await failed.adapter.turns!(ref)).toEqual({ ok: true, value: { turns: [] } });
    expect(await failed.adapter.status!(ref)).toMatchObject({
      ok: true,
      value: { status: 'failed' },
    });
  });

  test('reports live state, the last reply and whether a receipt was observed', async () => {
    const { adapter } = await app({ steps: conversation(), run: 'CASCADE_RUN_STATUS_RUNNING' });
    const running = await adapter.status!(ref, ms(5), { executionId: ID, inputId: 'input-1' });
    expect(running).toMatchObject({
      ok: true,
      value: {
        ref,
        title: 'Probe',
        status: 'running',
        lastReply: 'done https://example.test/c',
        lastReplyAt: ms(7),
        turnEnds: [
          { id: 'step-2', startedAt: ms(4), at: ms(7), message: 'done https://example.test/c' },
        ],
        inputEvidence: {
          receipt: { executionId: ID, inputId: 'input-1' },
          state: 'observed',
          replyAvailability: 'complete',
          replyReport: 'see https://example.test/a',
          replyAt: ms(3),
        },
      },
    });
    const live = await adapter.status!(ref, undefined, { executionId: ID, inputId: 'input-3' });
    expect(live.ok && live.value.inputEvidence).toEqual({
      receipt: { executionId: ID, inputId: 'input-3' },
      state: 'observed',
      exchange: [],
      exchangeCut: true,
    });
    const pending = await adapter.status!(ref, undefined, { executionId: ID, inputId: 'later' });
    expect(pending.ok && pending.value.inputEvidence).toEqual({
      receipt: { executionId: ID, inputId: 'later' },
      state: 'pending',
    });
    expect(
      await adapter.status!(ref, undefined, { executionId: 'other', inputId: 'input-1' })
    ).toMatchObject({ ok: false, reason: 'not_found' });
    expect(await adapter.status!({ ...ref, id: 'other' })).toMatchObject({
      ok: false,
      reason: 'not_found',
    });
  });

  test('offers neither while the app is closed', async () => {
    const { adapter, withdrawAdvertisement } = await app();
    await withdrawAdvertisement();
    expect(adapter.capabilities).toEqual(['find']);
    expect(adapter.unsupportedCapabilities).toMatchObject({
      status: expect.any(String),
      turns: expect.any(String),
    });
    expect(await adapter.status!(ref)).toMatchObject({ ok: false, reason: 'unreachable' });
  });
});

describe('createAntigravityDesktopDiscovery start', () => {
  const request = (folder: string, extra: Record<string, unknown> = {}) =>
    ({
      place: { machine: 'mini6', folder, name: 'work' },
      title: 'Throwaway',
      message: 'go',
      ...extra,
    }) as never;
  const folderIn = (home: string) => {
    const folder = join(home, 'work');
    mkdirSync(folder);
    return folder;
  };

  test('creates an interactive conversation in the folder, names it and sends the message', async () => {
    const { adapter, calls, home } = await app();
    const folder = folderIn(home);
    const result = await adapter.start!(request(folder), context);
    expect(calls.map((call) => call.method)).toEqual([
      'GetCascadeModelConfigData',
      'StartCascade',
      'UpdateConversationAnnotations',
      'GetAllCascadeTrajectories',
      'GetCascadeTrajectorySteps',
      'GetAllCascadeTrajectories',
      'SendUserCascadeMessage',
      'GetCascadeTrajectorySteps',
    ]);
    expect(calls[1].body).toEqual({
      items: [],
      workspaceUris: [pathToFileURL(realpathSync(folder)).href],
      source: 'CORTEX_TRAJECTORY_SOURCE_INTERACTIVE_CASCADE',
      trajectoryType: 'CORTEX_TRAJECTORY_TYPE_INTERACTIVE_CASCADE',
    });
    expect(calls[2].body).toEqual({
      cascadeId: STARTED,
      annotations: { title: 'Throwaway' },
      mergeAnnotations: true,
    });
    const sent = calls.find((call) => call.method === 'SendUserCascadeMessage')!;
    expect(sent.body).toMatchObject({
      cascadeId: STARTED,
      items: [{ text: 'go' }],
      cascadeConfig: {
        plannerConfig: { conversational: {}, requestedModel: { model: DEFAULT_MODEL } },
      },
    });
    expect(result).toMatchObject({
      ok: true,
      value: {
        ref: { adapter: 'antigravity-desktop', id: STARTED },
        title: 'Throwaway',
        place: { machine: 'mini6', folder: realpathSync(folder) },
        receipt: { executionId: STARTED, inputId: sent.body.clientMessageId as string },
      },
    });
  });

  test('refuses a provider, a model, an effort or folder preparation without creating anything', async () => {
    const { adapter, calls, home } = await app();
    const folder = folderIn(home);
    for (const extra of [
      { model: 'gemini-3-pro' },
      { effort: 'high' },
      { provider: 'google' },
      { preparation: { kind: 'worktree' } },
    ])
      expect(await adapter.start!(request(folder, extra), context)).toMatchObject({
        ok: false,
        notSent: true,
      });
    expect(calls).toHaveLength(0);
  });

  test('refuses while the app is closed without creating anything', async () => {
    const { adapter, calls, home, withdrawAdvertisement } = await app();
    const folder = folderIn(home);
    await withdrawAdvertisement();
    expect(await adapter.start!(request(folder), context)).toMatchObject({
      ok: false,
      reason: 'unreachable',
      notSent: true,
    });
    expect(calls).toHaveLength(0);
  });

  test('warns that a conversation may exist after an unclear start failure', async () => {
    const { adapter, calls, home } = await app({ startStatus: 500 });
    const result = await adapter.start!(request(folderIn(home)), context);
    expect(result).toMatchObject({ ok: false, reason: 'unreachable' });
    expect(!result.ok && result.detail).toContain('A conversation may exist anyway');
    expect(calls.map((call) => call.method)).toEqual(['GetCascadeModelConfigData', 'StartCascade']);
  });

  test('creates nothing when the app reports no default model for new conversations', async () => {
    const { adapter, calls, home } = await app({ defaultModel: null });
    expect(await adapter.start!(request(folderIn(home)), context)).toMatchObject({
      ok: false,
      reason: 'unreachable',
      notSent: true,
    });
    expect(calls.map((call) => call.method)).toEqual(['GetCascadeModelConfigData']);
  });

  test('sends nothing to a conversation it could not name, and says which one exists', async () => {
    const { adapter, calls, home } = await app({ annotateStatus: 500 });
    const result = await adapter.start!(request(folderIn(home)), context);
    expect(result).toMatchObject({ ok: false, reason: 'unreachable' });
    expect(!result.ok && result.detail).toContain(STARTED);
    expect(!result.ok && result.notSent).toBeFalsy();
    expect(calls.some((call) => call.method === 'SendUserCascadeMessage')).toBe(false);
  });

  test('reports the confirmed title, not an older catalog title', async () => {
    const { adapter, home } = await app({ catalogTitle: 'Untitled Antigravity session' });
    const result = await adapter.start!(request(folderIn(home)), context);
    expect(result).toMatchObject({ ok: true, value: { title: 'Throwaway' } });
  });

  test('says the conversation is unlisted when the catalog never shows it', async () => {
    const { control, home, clock } = await app({ uncatalogued: true });
    const result = await control.start(request(folderIn(home)), context);
    expect(result).toMatchObject({ ok: false, reason: 'unreachable' });
    expect(!result.ok && result.detail).toContain(STARTED);
    expect(!result.ok && result.notSent).toBeFalsy();
    expect(clock()).toBeGreaterThanOrEqual(20_000);
  });

  test('names the created conversation when its first message fails', async () => {
    const { adapter, home } = await app({ sendStatus: 401 });
    const result = await adapter.start!(request(folderIn(home)), context);
    expect(result).toMatchObject({ ok: false, reason: 'unreachable' });
    expect(!result.ok && result.detail).toContain(STARTED);
    expect(!result.ok && result.detail).toContain('Do not start again');
    expect(!result.ok && result.notSent).toBeFalsy();
  });
});

describe('createAntigravityDesktopDiscovery rename and archive', () => {
  const ref = { adapter: 'antigravity-desktop', id: ID };
  const annotates = (calls: Call[]) =>
    calls.filter((call) => call.method === 'UpdateConversationAnnotations');

  test('renames the conversation and confirms the title the app reports', async () => {
    const { adapter, calls, annotations } = await app();
    expect(await adapter.rename!(ref, 'New name', context)).toEqual({
      ok: true,
      value: { renamed: true, title: 'New name' },
    });
    expect(annotates(calls)[0].body).toEqual({
      cascadeId: ID,
      annotations: { title: 'New name' },
      mergeAnnotations: true,
    });
    expect(annotations[ID].title).toBe('New name');
  });

  test('rereads for a while, then reports a rename the app did not show as unconfirmed', async () => {
    const { control, calls, clock } = await app({ keepAnnotations: true });
    const result = await control.rename(ref, 'New name', context);
    expect(result).toMatchObject({ ok: false, reason: 'unreachable' });
    expect(!result.ok && result.detail).toContain('does not show it');
    expect(clock()).toBeGreaterThanOrEqual(5_000);
    expect(
      calls.filter((call) => call.method === 'GetAllCascadeTrajectories').length
    ).toBeGreaterThan(1);
  });

  test('passes on a failed confirmation read instead of a generic message', async () => {
    const { control } = await app({ runsStatus: 500 });
    expect(await control.rename(ref, 'New name', context)).toMatchObject({
      ok: false,
      reason: 'unreachable',
      detail: 'Antigravity Desktop failed GetAllCascadeTrajectories (500).',
    });
  });

  test('archives the conversation once admitted and confirms the archived flag', async () => {
    const { adapter, calls, annotations } = await app();
    expect(await adapter.archive!(ref, () => null)).toEqual({
      ok: true,
      value: { archived: true },
    });
    expect(annotates(calls)[0].body).toEqual({
      cascadeId: ID,
      annotations: { archived: true },
      mergeAnnotations: true,
    });
    expect(annotations[ID].archived).toBe(true);
    expect(await adapter.archive!(ref, () => null)).toEqual({
      ok: true,
      value: { archived: false },
    });
    expect(annotates(calls)).toHaveLength(1);
  });

  test('fills the page with open work when archived rows take the first slots', async () => {
    const { adapter } = await app({
      catalog: [
        { id: 'archived-new', title: 'Archived', updatedAt: 3 },
        { id: ID, title: 'Probe', updatedAt: 1 },
      ],
      archived: ['archived-new'],
    });
    const groups = await adapter.find({ includeClosed: false, limit: 1 });
    expect(groups.flatMap((group) => group.work.map((work) => work.ref.id))).toEqual([ID]);
  });

  test('asks the app nothing when the catalog has no conversations', async () => {
    const { adapter, calls } = await app({ catalog: [] });
    expect(await adapter.find({ includeClosed: false, limit: 10 })).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  test('hides an archived conversation from open work and refuses sends to it', async () => {
    const { adapter, calls } = await app();
    await adapter.archive!(ref, () => null);
    expect(await adapter.find({ includeClosed: false, limit: 10 })).toEqual([]);
    const [closed] = await adapter.find({ includeClosed: true, limit: 10 });
    expect(closed).toMatchObject({ openCount: 0, archivedCount: 1 });
    expect(closed.work[0]).toMatchObject({ ref, archived: true });
    expect(await adapter.status!(ref)).toMatchObject({ ok: true, value: { archived: true } });
    expect(await adapter.send!(ref, 'go', context)).toMatchObject({
      ok: false,
      reason: 'not_open',
      notSent: true,
    });
    expect(calls.some((call) => call.method === 'SendUserCascadeMessage')).toBe(false);
  });

  test('archives nothing when admission refuses', async () => {
    const { adapter, calls } = await app();
    const refused = { ok: false as const, reason: 'live_todo' as const, detail: 'busy' };
    expect(await adapter.archive!(ref, () => refused)).toEqual(refused);
    expect(annotates(calls)).toHaveLength(0);
  });

  test('refuses an unknown id or a closed app without changing anything', async () => {
    const { adapter, calls, withdrawAdvertisement } = await app();
    const other = { ...ref, id: 'other' };
    expect(await adapter.rename!(other, 'x', context)).toMatchObject({ reason: 'not_found' });
    expect(await adapter.archive!(other, () => null)).toMatchObject({ reason: 'not_found' });
    await withdrawAdvertisement();
    expect(adapter.capabilities).toEqual(['find']);
    expect(adapter.unsupportedCapabilities).toMatchObject({
      start: expect.any(String),
      rename: expect.any(String),
      archive: expect.any(String),
    });
    expect(await adapter.rename!(ref, 'x', context)).toMatchObject({ reason: 'unreachable' });
    expect(await adapter.archive!(ref, () => null)).toMatchObject({ reason: 'unreachable' });
    expect(annotates(calls)).toHaveLength(0);
  });
});
