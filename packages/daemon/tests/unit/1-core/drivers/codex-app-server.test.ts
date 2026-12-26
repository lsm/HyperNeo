import {
  configureLogger,
  getLoggerConfig,
  LogLevel,
  subscribeToStructuredLogs,
} from '../../../../src/lib/logger.ts';
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { selectCodexConfiguration } from '../../../../src/lib/drivers/codex-start-configuration.ts';
import {
  type CodexAppServer,
  compactCodexThread,
  CodexConnectError,
  codexConnectError,
  connectRecoveredCodexAppServer,
  connectCodexAppServer,
  startCodexBootstrapServer,
  syncOnCodexTurns,
} from '../../../../src/lib/drivers/codex-app-server';

describe('connectCodexAppServer', () => {
  let dir: string;
  let server: Server;
  let sockets: WebSocketServer;

  afterEach(async () => {
    sockets.close();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  async function listen(): Promise<{
    path: string;
    seen: Array<{ method: string; params: unknown }>;
  }> {
    dir = mkdtempSync(join(tmpdir(), 'codex-app-server-'));
    const path = join(dir, 'control.sock');
    const seen: Array<{ method: string; params: unknown }> = [];
    server = createServer();
    sockets = new WebSocketServer({ server });
    sockets.on('connection', (socket) => {
      socket.on('message', (data) => {
        const message = JSON.parse(String(data));
        seen.push({ method: message.method, params: message.params });
        if (message.id === undefined) return;
        socket.send(
          JSON.stringify(
            message.method === 'thread/start'
              ? { id: message.id, result: { thread: { id: 'th1' } } }
              : message.method === 'initialize'
                ? { id: message.id, result: {} }
                : { id: message.id, error: { message: 'no such method' } }
          )
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    return { path, seen };
  }

  test('initializes, answers calls and turns JSON-RPC errors into throws', async () => {
    const { path, seen } = await listen();
    const client = await connectCodexAppServer(path);
    try {
      expect(await client.call('thread/start', { cwd: '/focus' })).toEqual({
        thread: { id: 'th1' },
      });
      await expect(client.call('thread/fly', {})).rejects.toThrow('thread/fly');
      expect(seen.map((message) => message.method)).toEqual([
        'initialize',
        'initialized',
        'thread/start',
        'thread/fly',
      ]);
      expect(seen[0].params).toEqual({
        clientInfo: { name: 'hyperneo', title: 'HyperNeo', version: '1' },
        capabilities: { experimentalApi: true },
      });
    } finally {
      client.close();
    }
  });

  test('syncOnCodexTurns syncs on turn start and completion while connected', async () => {
    const { path } = await listen();
    let syncs = 0;
    const client = syncOnCodexTurns(await connectCodexAppServer(path), () => syncs++);
    try {
      for (const method of ['turn/started', 'item/completed', 'turn/completed'])
        for (const peer of sockets.clients)
          peer.send(JSON.stringify({ method, params: { threadId: 'th1', turn: { id: 't1' } } }));
      const deadline = Date.now() + 1000;
      while (syncs < 2 && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 10));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(syncs).toBe(2);
    } finally {
      client.close();
    }
  });

  test.each([false, true])(
    'unsubscribes only its own turn at completion, including early notification: %s',
    async (early) => {
      const { path, seen } = await listen();
      let complete = () => {};
      sockets.removeAllListeners('connection');
      sockets.on('connection', (socket) => {
        complete = () =>
          socket.send(
            JSON.stringify({
              method: 'turn/completed',
              params: { threadId: 'owned-thread', turn: { id: 'owned-turn', status: 'completed' } },
            })
          );
        socket.on('message', (data) => {
          const message = JSON.parse(String(data));
          seen.push({ method: message.method, params: message.params });
          if (message.id === undefined) return;
          if (message.method === 'turn/start' && early) complete();
          socket.send(
            JSON.stringify({
              id: message.id,
              result: message.method === 'turn/start' ? { turn: { id: 'owned-turn' } } : {},
            })
          );
        });
      });
      const client = await connectCodexAppServer(path);
      try {
        await client.call('turn/start', { threadId: 'owned-thread', input: [] });
        if (!early) {
          await client.close();
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(seen.some((m) => m.method === 'thread/unsubscribe')).toBe(false);
          for (const peer of sockets.clients)
            peer.send(
              JSON.stringify({
                method: 'turn/completed',
                params: { threadId: 'other-thread', turn: { id: 'owned-turn' } },
              })
            );
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(seen.some((m) => m.method === 'thread/unsubscribe')).toBe(false);
          complete();
        }
        const deadline = Date.now() + 1000;
        while (!seen.some((m) => m.method === 'thread/unsubscribe') && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 10));
        expect(seen.filter((m) => m.method === 'thread/unsubscribe')).toEqual([
          { method: 'thread/unsubscribe', params: { threadId: 'owned-thread' } },
        ]);
      } finally {
        await client.close();
      }
    }
  );

  test.each([false, true])(
    'bounds deferred close retention when completion is missing or mismatched: %s',
    async (mismatched) => {
      const { path, seen } = await listen();
      sockets.removeAllListeners('connection');
      sockets.on('connection', (socket) => {
        socket.on('message', (data) => {
          const message = JSON.parse(String(data));
          seen.push({ method: message.method, params: message.params });
          if (message.id === undefined) return;
          socket.send(
            JSON.stringify({
              id: message.id,
              result: message.method === 'turn/start' ? { turn: { id: 'owned-turn' } } : {},
            })
          );
          if (message.method === 'turn/start' && mismatched)
            socket.send(
              JSON.stringify({
                method: 'turn/completed',
                params: { threadId: 'owned-thread', turn: { id: 'different-turn' } },
              })
            );
        });
      });
      const client = await connectCodexAppServer(path, 25);
      try {
        await client.call('turn/start', { threadId: 'owned-thread', input: [] });
        client.close();
        const deadline = Date.now() + 500;
        while (sockets.clients.size && Date.now() < deadline)
          await new Promise((done) => setTimeout(done, 5));
        expect(seen.filter((m) => m.method === 'thread/unsubscribe')).toEqual([
          { method: 'thread/unsubscribe', params: { threadId: 'owned-thread' } },
        ]);
        expect(sockets.clients.size).toBe(0);
        expect(seen.some((m) => m.method === 'turn/interrupt')).toBe(false);
      } finally {
        for (const peer of sockets.clients) peer.terminate();
        client.close();
      }
    }
  );

  test('logs unrecognized completion shape without its contents', async () => {
    const { path } = await listen();
    const config = getLoggerConfig();
    configureLogger({ level: LogLevel.WARN, filter: ['*'], excludeFilter: [] });
    const logs: string[] = [];
    const off = subscribeToStructuredLogs((event) => {
      if (event.message.startsWith('work.send app-server completion unrecognized'))
        logs.push(event.message);
    });
    const client = await connectCodexAppServer(path);
    try {
      for (const peer of sockets.clients)
        peer.send(
          JSON.stringify({
            method: 'turn/completed',
            params: { threadId: 'synthetic-thread', turn: {}, privateMarker: 'MUST_NOT_BE_LOGGED' },
          })
        );
      for (let n = 0; n < 50 && !logs.length; n++)
        await new Promise((done) => setTimeout(done, 10));
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain('"hasThreadId":true');
      expect(logs[0]).toContain('"hasTurnId":false');
      expect(logs[0]).not.toContain('MUST_NOT_BE_LOGGED');
    } finally {
      client.close();
      off();
      configureLogger(config);
    }
  });

  test('hands a server request that reuses a pending call id to request listeners', async () => {
    const { path } = await listen();
    sockets.removeAllListeners('connection');
    sockets.on('connection', (socket) => {
      socket.on('message', (data) => {
        const message = JSON.parse(String(data));
        if (message.id === undefined) return;
        if (message.method === 'thread/start')
          socket.send(
            JSON.stringify({
              id: message.id,
              method: 'item/tool/requestUserInput',
              params: { threadId: 'th1', questions: [] },
            })
          );
        socket.send(
          JSON.stringify({
            id: message.id,
            result: message.method === 'thread/start' ? { thread: { id: 'th1' } } : {},
          })
        );
      });
    });
    const client = await connectCodexAppServer(path);
    const requests: unknown[] = [];
    const notifications: unknown[] = [];
    client.onRequest?.((request) => requests.push(request));
    client.onNotification?.((notification) => notifications.push(notification));
    try {
      expect(await client.call('thread/start', { cwd: '/focus' })).toEqual({
        thread: { id: 'th1' },
      });
      expect(requests).toEqual([
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'item/tool/requestUserInput',
          params: { threadId: 'th1', questions: [] },
        },
      ]);
      expect(notifications).toEqual([]);
    } finally {
      client.close();
    }
  });

  test('an abort closes the socket and rejects a connect stuck in initialize', async () => {
    const { path, seen } = await listen();
    sockets.removeAllListeners('connection');
    sockets.on('connection', (socket) => {
      socket.on('message', (data) => seen.push(JSON.parse(String(data))));
    });
    const controller = new AbortController();
    const connecting = connectCodexAppServer(path, undefined, { signal: controller.signal });
    while (!seen.length) await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort(new Error('observer closed'));
    await expect(connecting).rejects.toThrow('observer closed');
    const deadline = Date.now() + 500;
    while (sockets.clients.size && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect(sockets.clients.size).toBe(0);
  });

  test('an already aborted signal never opens a socket', async () => {
    const { path } = await listen();
    let connections = 0;
    sockets.on('connection', () => connections++);
    await expect(
      connectCodexAppServer(path, undefined, { signal: AbortSignal.abort(new Error('gone')) })
    ).rejects.toThrow('gone');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(connections).toBe(0);
  });

  test('reports a dropped connection to onClose', async () => {
    const { path } = await listen();
    let closes = 0;
    const client = await connectCodexAppServer(path, undefined, { onClose: () => closes++ });
    expect(closes).toBe(0);
    for (const peer of sockets.clients) peer.terminate();
    const deadline = Date.now() + 500;
    while (!closes && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(closes).toBe(1);
    client.close();
  });

  test('fails to connect when nothing listens on the socket', async () => {
    dir = mkdtempSync(join(tmpdir(), 'codex-app-server-'));
    server = createServer();
    sockets = new WebSocketServer({ noServer: true });
    server.listen(join(dir, 'other.sock'));
    await expect(connectCodexAppServer(join(dir, 'missing.sock'))).rejects.toThrow();
  });

  test('names the socket and the cause when the control socket link points nowhere', async () => {
    dir = mkdtempSync(join(tmpdir(), 'codex-app-server-'));
    server = createServer();
    sockets = new WebSocketServer({ noServer: true });
    server.listen(join(dir, 'other.sock'));
    const link = join(dir, 'app-server-control.sock');
    symlinkSync(join(dir, 'deleted-by-tmp-cleanup'), link);
    const failure = await connectCodexAppServer(link).then(
      () => null,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(CodexConnectError);
    expect((failure as Error).message).toContain(link);
    expect((failure as Error).message).toContain(
      `points to ${join(dir, 'deleted-by-tmp-cleanup')}, which no longer exists`
    );
    expect((failure as Error).message).not.toContain('[object');
  });

  test('exposes configuration selection without creating a thread on catalog failure', async () => {
    const { path, seen } = await listen();
    const client = await connectCodexAppServer(path);
    try {
      expect(await selectCodexConfiguration({ model: 'sol 6.1' }, client)).toMatchObject({
        ok: false,
        reason: 'unreachable',
      });
      expect(seen.map((message) => message.method)).toEqual([
        'initialize',
        'initialized',
        'model/list',
      ]);
    } finally {
      client.close();
    }
  });
});

describe('startCodexBootstrapServer', () => {
  let directory = '';
  afterEach(() => {
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = '';
  });

  function executable(failInitialization = false) {
    directory = mkdtempSync(join(tmpdir(), 'codex-bootstrap-'));
    const command = join(directory, 'codex');
    const persisted = join(directory, 'saved.json');
    writeFileSync(
      command,
      `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const seen = [];
const lines = readline.createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const message = JSON.parse(line);
  seen.push({ method: message.method, params: message.params });
  if (message.id === undefined) return;
  const response = ${failInitialization} && message.method === 'initialize'
    ? { error: { code: -1, message: 'initialization failed' } }
    : { result: message.method === 'thread/start' ? { thread: { id: 'saved-thread' } } : {} };
  process.stdout.write(JSON.stringify({ id: message.id, ...response }) + '\\n');
});
lines.on('close', () => {
  fs.writeFileSync(${JSON.stringify(persisted)}, JSON.stringify(seen));
});
`,
      { mode: 0o700 }
    );
    return { command, persisted };
  }

  test('flushes the saved thread through EOF and waits for process exit before resolving close', async () => {
    const f = executable();
    const client = await startCodexBootstrapServer(f.command);
    try {
      expect(await client.call('thread/start', { cwd: '/focus' })).toEqual({
        thread: { id: 'saved-thread' },
      });
      await client.call('thread/name/set', { threadId: 'saved-thread', name: 'Desktop chat' });
      expect(existsSync(f.persisted)).toBe(false);
      await Promise.all([client.close(), client.close()]);
      const seen = JSON.parse(readFileSync(f.persisted, 'utf8'));
      expect(seen.map((message: { method: string }) => message.method)).toEqual([
        'initialize',
        'initialized',
        'thread/start',
        'thread/name/set',
      ]);
      expect(seen[0].params).toEqual({
        clientInfo: { name: 'hyperneo', title: 'HyperNeo', version: '1' },
        capabilities: { experimentalApi: true },
      });
      await expect(client.call('turn/start', {})).rejects.toThrow('closed');
    } finally {
      await client.close();
    }
  });

  test('closes its owned process after failed initialization', async () => {
    const f = executable(true);
    await expect(startCodexBootstrapServer(f.command)).rejects.toThrow('initialization failed');
    expect(
      JSON.parse(readFileSync(f.persisted, 'utf8')).map(
        (message: { method: string }) => message.method
      )
    ).toEqual(['initialize']);
  });
});

describe('connectRecoveredCodexAppServer', () => {
  test('recovers an unreachable app-server once and leaves other failures alone', async () => {
    const running = { call: async () => ({}), close: () => {} };
    const down = new CodexConnectError('down');
    let failures: Error[] = [];
    let recoveries = 0;
    const connect = () =>
      connectRecoveredCodexAppServer(
        async () => {
          const failure = failures.shift();
          if (failure) throw failure;
          return running;
        },
        async () => {
          recoveries++;
          return recoveries < 3;
        }
      );
    expect(await connect()).toBe(running);
    expect(recoveries).toBe(0);
    failures = [down];
    expect(await connect()).toBe(running);
    failures = [down, down];
    await expect(connect()).rejects.toBe(down);
    expect(recoveries).toBe(2);
    failures = [down];
    await expect(connect()).rejects.toBe(down);
    expect(recoveries).toBe(3);
    failures = [new Error('initialize failed')];
    await expect(connect()).rejects.toThrow('initialize failed');
    expect(recoveries).toBe(3);
  });

  test('passes the signal to each attempt and stops after an abort', async () => {
    const controller = new AbortController();
    const signals: Array<AbortSignal | undefined> = [];
    let recoveries = 0;
    const failure = connectRecoveredCodexAppServer(
      async (signal) => {
        signals.push(signal);
        controller.abort(new Error('observer closed'));
        throw new CodexConnectError('down');
      },
      async () => {
        recoveries++;
        return true;
      },
      controller.signal
    );
    await expect(failure).rejects.toThrow('observer closed');
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    expect(recoveries).toBe(0);
  });

  test('gives up at the deadline while recovery stalls', async () => {
    const signals: AbortSignal[] = [];
    let attempts = 0;
    const failure = connectRecoveredCodexAppServer(
      async (signal) => {
        attempts++;
        if (signal) signals.push(signal);
        throw new CodexConnectError('down');
      },
      () => new Promise<boolean>(() => {}),
      undefined,
      30
    );
    await expect(failure).rejects.toThrow('timed out');
    expect(attempts).toBe(1);
    expect(signals[0]?.aborted).toBe(true);
  });
});

describe('codexConnectError', () => {
  const bunEvent = {
    type: 'error',
    message: "WebSocket connection to 'ws+unix:///x/control.sock:/' failed: Failed to connect",
  };

  test('turns a WebSocket error event into an Error naming the socket and the event text', () => {
    const error = codexConnectError('/x/control.sock', bunEvent, { exists: true });
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe(
      "Could not connect to the Codex app-server at /x/control.sock: WebSocket connection to 'ws+unix:///x/control.sock:/' failed: Failed to connect"
    );
    expect(error.cause).toBe(bunEvent);
  });

  test('says when the socket link points to a file that is gone', () => {
    const error = codexConnectError('/x/control.sock', bunEvent, {
      exists: false,
      target: '/private/tmp/codex-daemon-501/abc',
    });
    expect(error.message).toBe(
      'Could not connect to the Codex app-server at /x/control.sock: it points to /private/tmp/codex-daemon-501/abc, which no longer exists'
    );
  });

  test('says when there is no socket file at all and keeps an Error cause text', () => {
    const cause = new Error('connect ENOENT /x/control.sock');
    const error = codexConnectError('/x/control.sock', cause, { exists: false });
    expect(error.message).toBe(
      'Could not connect to the Codex app-server at /x/control.sock: there is no socket file there'
    );
    expect(error.cause).toBe(cause);
  });
});

describe('compactCodexThread', () => {
  test('interruption ends the wait before any summary notification', async () => {
    let notify: Parameters<NonNullable<CodexAppServer['onNotification']>>[0] = () => {};
    let subscribed = false;
    const server: CodexAppServer = {
      close() {},
      onNotification(listener) {
        subscribed = true;
        notify = listener;
        return () => {
          subscribed = false;
        };
      },
      async call(method) {
        if (method === 'thread/compact/start') {
          for (const [event, id, status] of [
            ['turn/started', 'summary', 'inProgress'],
            ['turn/completed', 'old', 'completed'],
            ['turn/completed', 'summary', 'interrupted'],
          ])
            notify({
              jsonrpc: '2.0',
              method: event,
              params: { threadId: 'worker', turn: { id, status } },
            });
        }
        return {};
      },
    };
    expect(await compactCodexThread(server, 'worker')).toBeNull();
    expect(subscribed).toBe(false);
  });
});
