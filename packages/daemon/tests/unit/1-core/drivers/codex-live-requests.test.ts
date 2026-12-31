import { describe, expect, test } from 'bun:test';
import type { JsonRpcNotification, JsonRpcRequest } from '@hyperneo/shared';
import {
  CodexRequestError,
  type CodexAppServer,
} from '../../../../src/lib/drivers/codex-app-server';
import {
  codexPromptText,
  createCodexLiveRequests,
  type CodexLiveRequestsDeps,
  type CodexOpenThread,
} from '../../../../src/lib/drivers/codex-live-requests';

type Call = {
  method: string;
  threadId: unknown;
  params: Record<string, unknown>;
  resolve(value: unknown): void;
  reject(error: Error): void;
};

class FakeServer implements CodexAppServer {
  calls: Call[] = [];
  closed = false;
  listener?: (message: JsonRpcNotification) => void;
  requestListener?: (message: JsonRpcRequest) => void;
  listFailure?: Error;
  constructor(
    private readonly onClose: () => void,
    private readonly loaded: string[]
  ) {}
  call(method: string, params: Record<string, unknown>) {
    if (method === 'thread/loaded/list' && this.listFailure)
      return Promise.reject(this.listFailure);
    if (method === 'thread/loaded/list')
      return Promise.resolve(
        params.cursor
          ? { data: this.loaded.slice(1) }
          : { data: this.loaded.slice(0, 1), nextCursor: 'next' }
      );
    return new Promise<unknown>((resolve, reject) =>
      this.calls.push({ method, threadId: params.threadId, params, resolve, reject })
    );
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.onClose();
  }
  onNotification(listener: (message: JsonRpcNotification) => void) {
    this.listener = listener;
    return () => {};
  }
  onRequest(listener: (message: JsonRpcRequest) => void) {
    this.requestListener = listener;
    return () => {};
  }
  ask(id: number, method: string, params: Record<string, unknown>) {
    this.requestListener?.({ jsonrpc: '2.0', id, method, params });
  }
  send(method: string, params: Record<string, unknown>) {
    this.listener?.({ jsonrpc: '2.0', method, params });
  }
  take(method: string) {
    const index = this.calls.findIndex((call) => call.method === method);
    if (index < 0) throw new Error(`no pending ${method}; have ${this.methods()}`);
    return this.calls.splice(index, 1)[0];
  }
  methods() {
    return this.calls.map((call) => call.method).join(',');
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const waiting = { type: 'active', activeFlags: ['waitingOnUserInput'] };
const running = { type: 'active', activeFlags: [] };
const idle = { type: 'idle' };
const thread = (status: unknown, turns: unknown[] = []) => ({ thread: { status, turns } });

function harness(open: CodexOpenThread[] = [], failConnects = 0, listFailures: Error[] = []) {
  const servers: FakeServer[] = [];
  const timers: { ms: number; run: () => void; cancelled: boolean }[] = [];
  let failures = failConnects;
  const deps: CodexLiveRequestsDeps = {
    connect: async (_signal, onClose) => {
      if (failures-- > 0) throw new Error('no socket');
      const server = new FakeServer(onClose, ['closed', ...open.map((thread) => thread.threadId)]);
      server.listFailure = listFailures[servers.length];
      servers.push(server);
      return server;
    },
    readOpenThread: async (threadId) => {
      if (threadId === 'unreadable') throw new Error('database is locked');
      return open.find((thread) => thread.threadId === threadId) ?? null;
    },
    schedule: (run, ms) => {
      const timer = { ms, run, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  };
  const fire = async () => {
    const timer = timers.find((entry) => !entry.cancelled);
    if (!timer) throw new Error('no timer');
    timer.cancelled = true;
    timer.run();
    await tick();
    return timer.ms;
  };
  return { deps, servers, timers, fire, server: () => servers.at(-1)! };
}

describe('createCodexLiveRequests', () => {
  test('a waiting edge reads settled only after a resume, and the thread detaches once it clears', async () => {
    const h = harness();
    const live = createCodexLiveRequests(h.deps);
    await tick();
    const server = h.server();
    server.send('thread/status/changed', { threadId: 't', status: waiting });
    expect(live.facts('t')).toMatchObject({
      live: { waiting: true, settled: false },
      reconciling: true,
    });
    const resume = server.take('thread/resume');
    expect(resume.threadId).toBe('t');
    resume.resolve(thread(waiting, [{ id: 'T1', status: 'inProgress' }]));
    await tick();
    expect(live.facts('t')).toMatchObject({
      live: { waiting: true, turnId: 'T1', settled: true },
      reconciling: false,
    });
    expect(server.calls).toHaveLength(0);

    server.send('thread/status/changed', { threadId: 't', status: running });
    expect(live.facts('t').live).toMatchObject({ turnId: 'T1', settled: false });
    server.take('thread/resume').resolve(thread(running, [{ id: 'T1', status: 'inProgress' }]));
    await tick();
    server.take('thread/unsubscribe').resolve({ status: 'unsubscribed' });
    await tick();
    expect(live.facts('t')).toMatchObject({
      live: { waiting: false, turnId: 'T1', settled: true },
      reconciling: false,
    });
    expect(server.calls).toHaveLength(0);
  });

  test('an older clear after a newer wait fences the resume until a later resume decides', async () => {
    const h = harness();
    const live = createCodexLiveRequests(h.deps);
    await tick();
    const server = h.server();
    server.send('thread/status/changed', { threadId: 't', status: waiting });
    const first = server.take('thread/resume');
    server.send('thread/status/changed', { threadId: 't', status: idle });
    first.resolve(thread(waiting, [{ id: 'T1', status: 'inProgress' }]));
    await tick();
    expect(live.facts('t')).toMatchObject({
      live: { waiting: false, settled: false },
      reconciling: true,
    });
    expect(await h.fire()).toBe(1_000);
    server.take('thread/resume').resolve(thread(waiting, [{ id: 'T1', status: 'inProgress' }]));
    await tick();
    expect(live.facts('t')).toMatchObject({
      live: { waiting: true, settled: true },
      reconciling: false,
    });
  });

  test('an older wait after a clear and its confirming resume reconciles again', async () => {
    const h = harness();
    const live = createCodexLiveRequests(h.deps);
    await tick();
    const server = h.server();
    server.send('thread/status/changed', { threadId: 't', status: idle });
    server.take('thread/resume').resolve(thread(idle, [{ id: 'T1', status: 'completed' }]));
    await tick();
    server.take('thread/unsubscribe').resolve({});
    await tick();
    server.send('thread/status/changed', { threadId: 't', status: waiting });
    expect(live.facts('t')).toMatchObject({
      live: { waiting: true, settled: false },
      reconciling: true,
    });
    server.take('thread/resume').resolve(thread(idle, [{ id: 'T1', status: 'completed' }]));
    await tick();
    server.take('thread/unsubscribe').resolve({});
    await tick();
    expect(live.facts('t')).toMatchObject({
      live: { waiting: false, settled: true },
      reconciling: false,
    });
  });

  test('a long chat settles from its latest turns without asking for its whole history', async () => {
    const h = harness();
    const live = createCodexLiveRequests(h.deps);
    await tick();
    const server = h.server();
    live.reconcile('t', 'T3');
    const resume = server.take('thread/resume');
    expect(resume.params).toEqual({
      threadId: 't',
      excludeTurns: true,
      initialTurnsPage: { limit: 50, itemsView: 'notLoaded' },
      config: { thread_unload_delay_secs: 1 },
    });
    resume.resolve({
      ...thread(waiting),
      initialTurnsPage: {
        data: [
          { id: 'T3', status: 'inProgress' },
          { id: 'T2', status: 'completed' },
          { id: 'T1', status: 'inProgress' },
        ],
      },
    });
    await tick();
    expect(live.facts('t')).toMatchObject({
      live: { waiting: true, turnId: 'T3', settled: true },
      reconciling: false,
    });
    expect([...live.facts('t').terminal]).toEqual(['T2']);
    expect(server.closed).toBe(false);
  });

  test('an unloaded thread is settled as inactive and never resumed again', async () => {
    const h = harness();
    const live = createCodexLiveRequests(h.deps);
    await tick();
    const server = h.server();
    server.send('thread/status/changed', { threadId: 't', status: idle });
    server.take('thread/resume').resolve(thread(idle, [{ id: 'T1', status: 'completed' }]));
    await tick();
    server.take('thread/unsubscribe').resolve({ status: 'unsubscribed' });
    await tick();
    server.send('thread/status/changed', { threadId: 't', status: { type: 'notLoaded' } });
    await tick();
    expect(server.methods()).toBe('');
    expect(live.facts('t')).toMatchObject({
      live: { active: false, waiting: false, settled: true },
      reconciling: false,
    });
  });

  test('an unload keeps the pending check of a turn the rollout still shows open', async () => {
    const h = harness();
    const live = createCodexLiveRequests(h.deps);
    await tick();
    const server = h.server();
    live.reconcile('t', 'T2');
    server.take('thread/resume').resolve(thread(idle, [{ id: 'T1', status: 'completed' }]));
    await tick();
    server.send('thread/status/changed', { threadId: 't', status: { type: 'notLoaded' } });
    expect(server.methods()).toBe('');
    expect(live.facts('t').reconciling).toBe(true);
    await h.fire();
    server.take('thread/resume').resolve(thread(idle, [{ id: 'T2', status: 'interrupted' }]));
    await tick();
    expect(live.facts('t').reconciling).toBe(false);
    expect([...live.facts('t').terminal]).toEqual(['T1', 'T2']);
  });

  test('a fenced resume still records its terminal turns', async () => {
    const h = harness();
    const live = createCodexLiveRequests(h.deps);
    await tick();
    const server = h.server();
    live.reconcile('t', 'T1');
    const resume = server.take('thread/resume');
    server.send('thread/status/changed', { threadId: 't', status: running });
    resume.resolve(thread(idle, [{ id: 'T1', status: 'interrupted' }]));
    await tick();
    expect(live.facts('t').live?.settled).toBe(false);
    expect([...live.facts('t').terminal]).toEqual(['T1']);
    expect(live.facts('t').reconciling).toBe(false);
  });

  test('a waiting edge while the rollout moved to a new turn retries with a doubling backoff', async () => {
    const h = harness();
    const live = createCodexLiveRequests(h.deps);
    await tick();
    const server = h.server();
    live.reconcile('t', 'T2');
    server.take('thread/resume').resolve(thread(waiting, [{ id: 'T1', status: 'inProgress' }]));
    await tick();
    expect(live.facts('t').reconciling).toBe(true);
    expect(await h.fire()).toBe(1_000);
    server.take('thread/resume').reject(new CodexRequestError('thread/resume: busy', {}));
    await tick();
    expect(await h.fire()).toBe(2_000);
    server.take('thread/resume').resolve(thread(waiting, [{ id: 'T2', status: 'inProgress' }]));
    await tick();
    expect(live.facts('t')).toMatchObject({
      live: { turnId: 'T2', settled: true },
      reconciling: false,
    });
  });

  test('a resume timeout closes the socket and the reconnect re-marks open threads', async () => {
    const h = harness([{ threadId: 'open', turnId: 'T9' }]);
    const live = createCodexLiveRequests(h.deps);
    await tick();
    const first = h.server();
    first.take('thread/resume').resolve(thread(running, [{ id: 'T9', status: 'inProgress' }]));
    await tick();
    first.take('thread/unsubscribe').resolve({});
    first.send('thread/status/changed', { threadId: 't', status: waiting });
    first
      .take('thread/resume')
      .reject(new Error('thread/resume got no answer from the Codex app-server.'));
    await tick();
    expect(first.closed).toBe(true);
    expect(live.facts('open').live).toBeUndefined();
    expect(live.facts('t').live).toBeUndefined();
    expect(await h.fire()).toBe(1_000);
    const second = h.server();
    expect(second).not.toBe(first);
    expect(second.take('thread/resume').threadId).toBe('open');
  });

  test('reconnects back off while a resume never gets an answer, and reset once one does', async () => {
    const h = harness([{ threadId: 'open', turnId: 'T9' }]);
    const live = createCodexLiveRequests(h.deps);
    await tick();
    const delays: number[] = [];
    for (let i = 0; i < 8; i++) {
      h.server()
        .take('thread/resume')
        .reject(new Error('thread/resume got no answer from the Codex app-server.'));
      await tick();
      delays.push(await h.fire());
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
    h.server().take('thread/resume').resolve(thread(idle));
    await tick();
    h.server().close();
    expect(await h.fire()).toBe(1_000);
    await live.close();
  });

  test('an answered thread cannot reset backoff while another resume is unanswered', async () => {
    const h = harness([{ threadId: 'healthy' }, { threadId: 'stuck' }]);
    const live = createCodexLiveRequests(h.deps);
    await tick();
    try {
      for (const delay of [1_000, 2_000, 4_000]) {
        const server = h.server();
        const healthy = server.take('thread/resume');
        const stuck = server.take('thread/resume');
        expect(healthy.threadId).toBe('healthy');
        expect(stuck.threadId).toBe('stuck');
        healthy.resolve(thread(waiting));
        await tick();
        stuck.reject(new Error('thread/resume got no answer'));
        await tick();
        expect(await h.fire()).toBe(delay);
      }
      h.server().take('thread/resume').resolve(thread(waiting));
      h.server().take('thread/resume').resolve(thread(waiting));
      await tick();
      h.server().close();
      expect(await h.fire()).toBe(1_000);
    } finally {
      await live.close();
    }
  });

  test('an unsubscribe timeout reconnects', async () => {
    const h = harness();
    const live = createCodexLiveRequests(h.deps);
    await tick();
    const server = h.server();
    server.send('thread/status/changed', { threadId: 't', status: idle });
    server.take('thread/resume').resolve(thread(idle));
    await tick();
    server.take('thread/unsubscribe').reject(new Error('thread/unsubscribe got no answer'));
    await tick();
    expect(server.closed).toBe(true);
    await h.fire();
    expect(h.servers).toHaveLength(2);
  });

  test('a wait that starts during a socket drop is picked up after reconnect', async () => {
    const h = harness([], 0);
    const live = createCodexLiveRequests(h.deps);
    await tick();
    h.server().close();
    expect(live.facts('t').live).toBeUndefined();
    live.reconcile('t');
    expect(live.facts('t').reconciling).toBe(false);
    await h.fire();
    const server = h.server();
    server.send('thread/status/changed', { threadId: 't', status: waiting });
    server.take('thread/resume').resolve(thread(waiting, [{ id: 'T1', status: 'inProgress' }]));
    await tick();
    expect(live.facts('t')).toMatchObject({ live: { waiting: true, settled: true } });
  });

  test('a loaded-list timeout reconnects, while a refused list keeps the socket', async () => {
    const h = harness([], 0, [
      new Error('thread/loaded/list got no answer from the Codex app-server.'),
      new CodexRequestError('thread/loaded/list: unsupported', {}),
    ]);
    const live = createCodexLiveRequests(h.deps);
    await tick();
    expect(h.servers[0].closed).toBe(true);
    expect(await h.fire()).toBe(1_000);
    expect(h.servers).toHaveLength(2);
    expect(h.servers[1].closed).toBe(false);
    await live.close();
  });

  test('a thread whose state cannot be read is reconciled without dropping the socket', async () => {
    const h = harness([{ threadId: 'unreadable' }]);
    const live = createCodexLiveRequests(h.deps);
    await tick();
    expect(h.server().closed).toBe(false);
    expect(h.server().take('thread/resume').threadId).toBe('unreadable');
    expect(live.facts('unreadable').reconciling).toBe(true);
    await live.close();
  });

  test('failed connects back off and close stops every retry', async () => {
    const h = harness([], 3);
    const live = createCodexLiveRequests(h.deps);
    await tick();
    expect(await h.fire()).toBe(1_000);
    expect(await h.fire()).toBe(2_000);
    expect(await h.fire()).toBe(4_000);
    expect(h.servers).toHaveLength(1);
    await live.close();
    expect(h.server().closed).toBe(true);
    expect(h.timers.every((timer) => timer.cancelled)).toBe(true);
  });

  test('turn events keep the live turn while subscribed', async () => {
    const h = harness();
    const live = createCodexLiveRequests(h.deps);
    await tick();
    const server = h.server();
    server.send('thread/status/changed', { threadId: 't', status: waiting });
    server.take('thread/resume').resolve(thread(waiting, [{ id: 'T1', status: 'inProgress' }]));
    await tick();
    server.send('turn/completed', { threadId: 't', turn: { id: 'T1', status: 'completed' } });
    server.send('turn/started', { threadId: 't', turn: { id: 'T2', status: 'inProgress' } });
    expect(live.facts('t')).toMatchObject({ live: { turnId: 'T2' } });
    expect([...live.facts('t').terminal]).toEqual(['T1']);
  });

  test('a prompt replayed beside the resume response counts, newest first, until resolved', async () => {
    const h = harness();
    const live = createCodexLiveRequests(h.deps);
    await tick();
    const server = h.server();
    const question = (text: string) => ({
      threadId: 't',
      turnId: 'T1',
      questions: [{ header: 'Q', question: text, isSecret: false }],
    });
    server.send('thread/status/changed', { threadId: 't', status: waiting });
    server.take('thread/resume').resolve(thread(waiting, [{ id: 'T1', status: 'inProgress' }]));
    server.ask(2, 'item/tool/requestUserInput', question('older'));
    await tick();
    expect(live.facts('t').prompts).toEqual([{ turnId: 'T1', text: 'older' }]);

    server.ask(3, 'item/tool/requestUserInput', question('newer'));
    server.ask(4, 'mcpServer/elicitation/request', { threadId: 't', turnId: null, message: 'x' });
    expect(live.facts('t').prompts).toEqual([
      { turnId: 'T1', text: 'older' },
      { turnId: 'T1', text: 'newer' },
    ]);
    server.send('serverRequest/resolved', { threadId: 't', requestId: 3 });
    expect(live.facts('t').prompts).toEqual([{ turnId: 'T1', text: 'older' }]);
  });

  test('distinct waits in one millisecond advance the stamp and a new turn resets it', async () => {
    const h = harness();
    const live = createCodexLiveRequests({ ...h.deps, now: () => 100 });
    await tick();
    const server = h.server();
    const ask = (id: number) =>
      server.ask(id, 'item/fileChange/requestApproval', { threadId: 't', turnId: 'T1' });
    const resolve = (requestId: number) =>
      server.send('serverRequest/resolved', { threadId: 't', requestId });
    server.send('thread/status/changed', { threadId: 't', status: waiting });
    server.take('thread/resume').resolve(thread(waiting, [{ id: 'T1', status: 'inProgress' }]));
    ask(1);
    await tick();
    expect(live.facts('t').waitBoundary).toEqual({ turnId: 'T1', wait: 0, at: 100 });

    resolve(1);
    ask(1);
    expect(live.facts('t').waitBoundary).toEqual({ turnId: 'T1', wait: 0, at: 100 });
    resolve(1);
    ask(2);
    resolve(2);
    ask(3);
    expect(live.facts('t').waitBoundary).toEqual({ turnId: 'T1', wait: 101, at: 100 });

    server.send('turn/completed', { threadId: 't', turn: { id: 'T1', status: 'completed' } });
    server.send('turn/started', { threadId: 't', turn: { id: 'T2', status: 'inProgress' } });
    server.send('thread/status/changed', { threadId: 't', status: waiting });
    server.take('thread/resume').resolve(thread(waiting, [{ id: 'T2', status: 'inProgress' }]));
    await tick();
    expect(live.facts('t').waitBoundary).toEqual({ turnId: 'T2', wait: 0, at: 100 });
    await live.close();
  });

  test('a detach or a new attach clears prompts, and a prompt during a pending detach is dropped', async () => {
    const h = harness();
    const live = createCodexLiveRequests(h.deps);
    await tick();
    const server = h.server();
    const ask = (id: number) =>
      server.ask(id, 'item/fileChange/requestApproval', { threadId: 't', turnId: 'T1' });
    server.send('thread/status/changed', { threadId: 't', status: waiting });
    server.take('thread/resume').resolve(thread(waiting, [{ id: 'T1', status: 'inProgress' }]));
    await tick();
    ask(1);
    expect(live.facts('t').prompts).toHaveLength(1);

    server.send('thread/status/changed', { threadId: 't', status: waiting });
    expect(live.facts('t').prompts).toEqual([]);
    server.take('thread/resume').resolve(thread(waiting, [{ id: 'T1', status: 'inProgress' }]));
    await tick();
    ask(2);

    server.send('thread/status/changed', { threadId: 't', status: running });
    server.take('thread/resume').resolve(thread(running, [{ id: 'T1', status: 'inProgress' }]));
    await tick();
    const unsubscribe = server.take('thread/unsubscribe');
    expect(live.facts('t').prompts).toEqual([]);
    ask(3);
    unsubscribe.resolve({ status: 'unsubscribed' });
    await tick();
    expect(live.facts('t').prompts).toEqual([]);
  });
});

describe('codexPromptText', () => {
  test.each([
    [
      'item/tool/requestUserInput',
      {
        questions: [
          { header: 'Branch', question: 'Which branch?', isSecret: false },
          { header: 'Token', question: 'Paste the token', isSecret: true },
        ],
      },
      'Which branch? Token',
    ],
    [
      'item/commandExecution/requestApproval',
      { command: 'rm -rf build', reason: 'clean' },
      'Approve command: rm -rf build — clean',
    ],
    ['item/fileChange/requestApproval', { reason: null }, 'Approve file changes'],
    ['item/permissions/requestApproval', { reason: 'network' }, 'Approve permissions — network'],
    ['mcpServer/elicitation/request', { serverName: 'gh', message: 'Pick a repo' }, 'Pick a repo'],
    ['mcpServer/elicitation/request', { serverName: 'gh', message: '' }, 'gh needs input'],
    ['item/unknown', {}, undefined],
  ])('%s', (method, params, expected) => {
    expect(codexPromptText(method, params)).toBe(expected);
  });
});
