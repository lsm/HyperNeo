import type { CodexAppServer } from '../../../../src/lib/drivers/codex-app-server';
import {
  subscribeToStructuredLogs,
  configureLogger,
  getLoggerConfig,
  LogLevel,
} from '../../../../src/lib/logger.ts';
import { afterEach, describe, expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withCodexDesktopIpc } from '../../../../src/lib/drivers/codex-desktop-ipc';
import { steerCodexDesktopTurn } from '../../../../src/lib/drivers/codex-desktop-handoff';
import { createCodexDesktopAdapter } from '../../../../src/lib/drivers/codex-desktop-adapter';
import { createWorkVerbOperations } from '../../../../src/lib/drivers/work-operations';
import { invokeOperation } from '../../../../src/lib/operations/invoke';
import { createOperationRegistry } from '../../../../src/lib/operations/registry';
import { Database } from '../../../../src/storage/sqlite-compat';
import { configureWorkerSandbox } from '../../../../src/lib/drivers/worker-sandbox';

interface Message {
  type: string;
  requestId: string;
  method?: string;
  sourceClientId?: string;
  targetClientId?: string;
  version?: number;
  response?: unknown;
  params?: Record<string, unknown>;
}

describe('withCodexDesktopIpc', () => {
  const noDesktopOpen: import('../../../../src/lib/runtime-spawn').SpawnFn = (args) => {
    if (args[0] === 'ps')
      return {
        stdout: new Response('/Applications/Codex.app/Contents/MacOS/Codex\n').body,
        stderr: null,
        exited: Promise.resolve(0),
        exitCode: 0,
        kill: () => {},
      };
    throw new Error('Synthetic Desktop open refused');
  };
  let directory = '';
  let server: Server | undefined;
  const sockets = new Set<Socket>();
  afterEach(async () => {
    configureWorkerSandbox(() => 'off');
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = '';
  });

  async function fixture(
    handle: (message: Message, socket: Socket, send: (response: object) => void) => void,
    initialization: object = { resultType: 'success', result: { clientId: 'neo-client' } }
  ) {
    directory = mkdtempSync(join(tmpdir(), 'codex-ipc-client-'));
    const path = join(directory, 'ipc.sock');
    const seen: Message[] = [];
    let resolveClosed = () => {};
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    server = createServer((socket) => {
      sockets.add(socket);
      socket.on('close', resolveClosed);
      let buffer = Buffer.alloc(0);
      const send = (response: object) => {
        const body = Buffer.from(JSON.stringify(response));
        const header = Buffer.alloc(4);
        header.writeUInt32LE(body.length);
        socket.write(header.subarray(0, 2));
        socket.write(Buffer.concat([header.subarray(2), body]));
      };
      socket.on('data', (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE(0)) {
          const size = buffer.readUInt32LE(0);
          const message = JSON.parse(buffer.subarray(4, 4 + size).toString()) as Message;
          buffer = buffer.subarray(4 + size);
          seen.push(message);
          if (message.method === 'initialize') {
            send({ type: 'response', requestId: message.requestId, ...initialization });
          } else {
            handle(message, socket, send);
          }
        }
      });
    });
    await new Promise<void>((resolve) => server!.listen(path, resolve));
    return { path, seen, closed };
  }

  describe('steerCodexDesktopTurn Desktop admission', () => {
    test('a slow Desktop owner past the old handoff deadline still receives the send', async () => {
      const ownerAt = Date.now() + 9_000;
      const f = await fixture((message, _socket, send) => {
        if (message.method === 'thread-owner-discovery') {
          if (Date.now() < ownerAt)
            return send({
              type: 'response',
              requestId: message.requestId,
              resultType: 'error',
              error: 'no-client-found',
            });
          return send({
            type: 'response',
            requestId: message.requestId,
            resultType: 'success',
            handledByClientId: 'slow-owner',
          });
        }
        if (message.method === 'thread-follower-steer-turn')
          return send({
            type: 'response',
            requestId: message.requestId,
            resultType: 'success',
            result: { result: { turnId: 'turn-1' } },
          });
        send({ type: 'response', requestId: message.requestId, resultType: 'success' });
      });
      const result = await steerCodexDesktopTurn(
        f.path,
        (args) => {
          if (args[0] !== 'open') throw new Error(`Unexpected spawn ${args[0]}`);
          return {
            stdout: null,
            stderr: new Response('').body,
            exited: Promise.resolve(0),
            exitCode: 0,
            kill: () => {},
          };
        },
        'thread-1',
        'now',
        'input-1',
        'auto',
        async () => true
      );
      expect(result).toMatchObject({
        reason: { ok: true, value: { delivered: true, steeredIntoTurnId: 'turn-1' } },
      });
      const methods = f.seen.map((message) => message.method);
      expect(methods).toContain('thread-follower-steer-turn');
    }, 30_000);

    test.each([
      ['/Applications/ChatGPT.app/Contents/MacOS/ChatGPT', true],
      ['/Users/test/Applications/Codex.app/Contents/MacOS/Codex', true],
      ['/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex', false],
      ['/usr/bin/sleep', false],
    ])(
      'detects the Desktop executable rather than its background CLI: %s',
      async (path, running) => {
        const probes: string[][] = [];
        const result = await steerCodexDesktopTurn(
          undefined,
          (args) => {
            probes.push(args);
            return {
              stdout: new Response(`${path}\n`).body,
              stderr: null,
              exited: Promise.resolve(0),
              exitCode: 0,
              kill: () => {},
            };
          },
          'thread-1',
          'marker',
          'input-1'
        );
        expect(probes).toEqual([['ps', '-axo', 'comm=']]);
        expect(result).toMatchObject(
          running ? { reason: { ok: false, reason: 'not_delivered' } } : { value: 'app-server' }
        );
      }
    );

    test.each(['linux', 'win32', 'darwin'] as const)(
      'probe launch failure respects the host contract: %s',
      async (platform) => {
        const result = await steerCodexDesktopTurn(
          undefined,
          () => {
            throw new Error('Synthetic ps missing');
          },
          'thread-1',
          'marker',
          'input-1',
          'auto',
          undefined,
          platform
        );
        expect(result).toMatchObject(
          platform === 'darwin'
            ? { reason: { ok: false, reason: 'not_delivered' } }
            : { value: 'app-server' }
        );
      }
    );

    test('opens while negative owner discovery is pending and waits for asynchronous ownership', async () => {
      let opened = false;
      let readyAt = Infinity;
      const f = await fixture((message, _socket, send) => {
        if (message.method === 'thread-owner-discovery' && Date.now() < readyAt) return;
        send({
          type: 'response',
          requestId: message.requestId,
          resultType: 'success',
          handledByClientId: 'desktop-owner',
          result: { result: { turnId: 'desktop-turn' } },
        });
      });
      const started = performance.now();
      const result = await steerCodexDesktopTurn(
        f.path,
        () => {
          opened = true;
          readyAt = Date.now() + 400;
          return {
            stdout: null,
            stderr: null,
            exited: Promise.resolve(0),
            exitCode: 0,
            kill: () => {},
          };
        },
        'thread-1',
        'marker',
        'input-1',
        'auto',
        async () => true
      );
      expect(result).toMatchObject({
        reason: { ok: true, value: { delivered: true, steeredIntoTurnId: 'desktop-turn' } },
      });
      expect(opened).toBe(true);
      expect(performance.now() - started).toBeLessThan(3_000);
    }, 10_000);

    test('refuses at the handoff deadline when Desktop never acquires the thread', async () => {
      const started = performance.now();
      const f = await fixture((message, _socket, send) =>
        send({
          type: 'response',
          requestId: message.requestId,
          resultType: 'error',
          error: 'no-client-found',
        })
      );
      const result = await steerCodexDesktopTurn(
        f.path,
        () => ({
          stdout: null,
          stderr: null,
          exited: Promise.resolve(0),
          exitCode: 0,
          kill: () => {},
        }),
        'thread-1',
        'marker',
        'input-1',
        'auto',
        async () => true
      );
      expect(result).toMatchObject({
        reason: {
          ok: false,
          reason: 'not_delivered',
          detail: expect.stringContaining('No background writer was started'),
        },
      });
      expect(f.seen.some((message) => message.method === 'thread-follower-steer-turn')).toBe(false);
      expect(performance.now() - started).toBeLessThan(31_000);
    }, 35_000);

    test('kills a stalled launcher and closes IPC at the existing-turn deadline', async () => {
      const f = await fixture((message, _socket, send) =>
        send({
          type: 'response',
          requestId: message.requestId,
          resultType: 'error',
          error: 'no-client-found',
        })
      );
      let killed = false;
      const started = performance.now();
      const result = await steerCodexDesktopTurn(
        f.path,
        () => ({
          stdout: null,
          stderr: null,
          exited: new Promise<number>(() => {}),
          exitCode: null,
          kill: () => {
            killed = true;
          },
        }),
        'thread-1',
        'marker',
        'input-1',
        'auto',
        async () => true
      );
      await f.closed;
      expect(result).toMatchObject({ reason: { ok: false, reason: 'not_delivered' } });
      expect(killed).toBe(true);
      expect(performance.now() - started).toBeLessThan(31_000);
      expect(f.seen.some((message) => message.method?.startsWith('thread-follower-'))).toBe(false);
    }, 35_000);

    test('opens an unloaded thread and waits for its Desktop owner before delivering', async () => {
      let opened = false;
      const f = await fixture((message, _socket, send) =>
        send({
          type: 'response',
          requestId: message.requestId,
          ...(message.method === 'thread-owner-discovery'
            ? opened
              ? { resultType: 'success', handledByClientId: 'desktop-owner' }
              : { resultType: 'error', error: 'no-client-found' }
            : { resultType: 'success', result: { result: { turnId: 'desktop-turn' } } }),
        })
      );
      const launched: string[][] = [];
      const result = await steerCodexDesktopTurn(
        f.path,
        (args) => {
          if (args[0] === 'ps')
            return {
              stdout: new Response('/Applications/Codex.app/Contents/MacOS/Codex\n').body,
              stderr: null,
              exited: Promise.resolve(0),
              exitCode: 0,
              kill: () => {},
            };
          launched.push(args);
          return {
            stdout: null,
            stderr: null,
            exitCode: null,
            exited: new Promise<number>((resolve) =>
              setTimeout(() => {
                opened = true;
                resolve(0);
              }, 20)
            ),
            kill: () => {},
          };
        },
        'thread-1',
        'ownership marker',
        'input-1'
      );
      expect(result).toEqual({
        reason: { ok: true, value: { delivered: true, steeredIntoTurnId: 'desktop-turn' } },
      });
      expect(launched).toEqual([['open', '-g', 'codex://threads/thread-1']]);
      expect(f.seen.at(-1)).toMatchObject({
        method: 'thread-follower-steer-turn',
        targetClientId: 'desktop-owner',
      });
    });

    test('routes to the shared app-server when running Desktop has no IPC endpoint', async () => {
      directory = mkdtempSync(join(tmpdir(), 'codex-running-no-ipc-'));
      expect(
        await steerCodexDesktopTurn(
          join(directory, 'missing.sock'),
          noDesktopOpen,
          'thread-1',
          'ownership marker',
          'input-1',
          'auto',
          async () => true
        )
      ).toEqual({ value: 'app-server' });
    });
  });

  describe('steerCodexDesktopTurn discovery fallback', () => {
    test('refuses when running Desktop discovery rejects the protocol before dispatch', async () => {
      const f = await fixture((message, _socket, send) =>
        send({
          type: 'response',
          requestId: message.requestId,
          resultType: 'error',
          error: 'request-version-mismatch',
        })
      );
      expect(
        await steerCodexDesktopTurn(f.path, noDesktopOpen, 'thread-1', 'now', 'input-1')
      ).toMatchObject({
        reason: {
          ok: false,
          reason: 'not_delivered',
          detail: expect.stringContaining('request-version-mismatch'),
        },
      });
      expect(f.seen.some((message) => message.method === 'thread-follower-steer-turn')).toBe(false);
    });
  });

  describe('Desktop-owned worker', () => {
    function driverFor(
      path: string,
      overrides: Partial<Parameters<typeof createCodexDesktopAdapter>[0]> = {}
    ) {
      const statePath = join(directory, 'overlap-state.sqlite');
      const db = new Database(statePath);
      db.exec(`CREATE TABLE threads (id TEXT, name TEXT, title TEXT, first_user_message TEXT, cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT, approval_mode TEXT DEFAULT 'never');
        CREATE TABLE projects (id TEXT, name TEXT);
        CREATE TABLE project_roots (project_id TEXT, path TEXT);`);
      for (const id of ['one', 'two']) {
        db.prepare(
          `INSERT INTO threads (id, name, title, first_user_message, cwd, source, archived, updated_at_ms, rollout_path) VALUES (?, 'Worker', '', '', '/synthetic', 'desktop', 0, 1, ?)`
        ).run(id, join(directory, 'rollout.jsonl'));
      }
      writeFileSync(
        join(directory, 'rollout.jsonl'),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-10-26T22:49:22.453Z',
          payload: { type: 'task_complete', turn_id: 'completed', last_agent_message: 'Done' },
        }) + '\n'
      );
      db.close();
      let nextId = 0;
      return createCodexDesktopAdapter({
        statePath,
        desktopSocketPath: path,
        desktopRunning: async () => true,
        worktreesDir: directory,
        machine: 'test',
        now: Date.now,
        spawn: noDesktopOpen,
        appServer: async () => {
          throw new Error('Alternate writer forbidden');
        },
        bootstrapServer: async () => {
          throw new Error('Bootstrap forbidden');
        },
        prepareDesktopProject: async () => {
          throw new Error('Project creation forbidden');
        },
        startDesktopTurn: async () => {
          throw new Error('New-thread route forbidden');
        },
        folderExists: () => true,
        makeFolder: () => {},
        homeDir: directory,
        gitCheckout: async () => null,
        newId: () => `input-${++nextId}`,
        ...overrides,
      });
    }

    async function operations(path: string, reportUncertain = async (_report: unknown) => {}) {
      const driver = driverFor(path);
      const registry = createOperationRegistry(
        createWorkVerbOperations({
          adapters: () => [driver],
          daemonName: 'test',
          reportUncertain,
          noticeReply: () => true,
          remote: { list: () => [], invoke: async () => ({}) },
        })
      );
      return (id = 'one') =>
        invokeOperation(
          registry,
          'work.send',
          {
            notice: true,
            ref: { adapter: driver.id, id },
            message: 'Identical input',
          },
          { source: 'mcp', role: 'neo', sessionId: 'neo' }
        );
    }

    test.each([
      { noOwner: false, reason: 'not_delivered', detail: 'thread-owner-discovery timed out' },
      { noOwner: true, reason: 'unreachable', detail: 'Alternate writer forbidden' },
    ])(
      'falls back for compaction only on confirmed owner absence ($noOwner)',
      async ({ noOwner, reason, detail }) => {
        const f = await fixture((message, _socket, send) => {
          expect(message.method).toBe('thread-owner-discovery');
          if (noOwner)
            send({
              type: 'response',
              requestId: message.requestId,
              resultType: 'error',
              error: 'no-client-found',
            });
        });
        const driver = driverFor(f.path);
        const result = await driver.compact!(
          { adapter: driver.id, id: 'one' },
          { from: 'neo', caller: { source: 'internal', role: 'neo' } }
        );
        expect(result).toMatchObject({
          ok: false,
          reason,
          detail: expect.stringContaining(detail),
        });
      }
    );

    test('a newer finished turn supersedes the compaction decision even when idle', async () => {
      const f = await fixture(() => {
        throw new Error('Unexpected Desktop request');
      });
      const driver = driverFor(f.path);
      const result = await driver.compact!(
        { adapter: driver.id, id: 'one' },
        { from: 'neo', caller: { source: 'internal' } },
        'previous'
      );
      expect(result).toMatchObject({ ok: false, reason: 'busy' });
      expect(f.seen).toHaveLength(0);
    });

    for (const desktop of [true, false]) {
      test.each(['aborted', 'saved', 'late', 'missing rollout', 'human after timeout'])(
        `reconciles %s compaction before input (Desktop owner: ${desktop})`,
        async (scenario) => {
          const accepted = Promise.withResolvers<void>();
          const calls: string[] = [];
          let now = Date.now();
          let notify: Parameters<NonNullable<CodexAppServer['onNotification']>>[0] = () => {};
          const append = (type: string, turn_id = 'summary') =>
            appendFileSync(
              rollout,
              JSON.stringify(
                type === 'compacted' ? { type } : { type: 'event_msg', payload: { type, turn_id } }
              ) + '\n'
            );
          const event = (method: string, status: string) =>
            notify({
              jsonrpc: '2.0',
              method,
              params: { threadId: 'one', turn: { id: 'summary', status } },
            });
          function start() {
            calls.push('compact');
            append('task_started');
            event('turn/started', 'inProgress');
            if (scenario === 'saved') append('compacted');
            accepted.resolve();
          }
          function stop() {
            calls.push('interrupt');
            append('turn_aborted');
            event('turn/completed', 'interrupted');
          }
          const f = await fixture((message, _socket, send) => {
            const reply = { type: 'response', requestId: message.requestId, resultType: 'success' };
            if (message.method === 'thread-owner-discovery') {
              send(
                desktop
                  ? { ...reply, handledByClientId: 'owner' }
                  : { ...reply, resultType: 'error', error: 'no-client-found' }
              );
              return;
            }
            if (message.method === 'thread-follower-compact-thread') start();
            if (message.method === 'thread-follower-interrupt-turn') stop();
            if (message.method === 'thread-follower-steer-turn') calls.push('send');
            send({ ...reply, result: { result: { turnId: 'next' } } });
          });
          const rollout = join(directory, 'rollout.jsonl');
          const driver = driverFor(f.path, {
            now: () => now,
            desktopRunning: async () => desktop,
            appServer: async () => ({
              onNotification(listener) {
                notify = listener;
                return () => {
                  notify = () => {};
                };
              },
              close() {},
              async call(method, params) {
                if (method === 'thread/compact/start') start();
                if (method === 'turn/interrupt') {
                  expect(params.turnId).toBe('summary');
                  stop();
                }
                if (method === 'thread/loaded/list') return { data: ['one'] };
                if (method === 'thread/turns/list' || method === 'thread/queue/list')
                  return { data: [] };
                if (method === 'thread/queue/add') {
                  calls.push('send');
                  return { queuedSubmission: { id: 'queued' } };
                }
                if (method === 'thread/queue/start') return { turn: { id: 'next' } };
                return {};
              },
            }),
          });
          const ref = { adapter: driver.id, id: 'one' };
          const neo = { from: 'neo', caller: { source: 'internal' as const } };
          const human = { from: 'chat', caller: { source: 'rpc' as const } };
          const compacting = driver.compact!(ref, neo);
          await accepted.promise;
          if (scenario === 'human after timeout') {
            now += 180_001;
            expect((await compacting).ok).toBe(false);
            expect(calls).toEqual(['compact']);
            expect(await driver.send!(ref, 'continue', human)).toMatchObject({
              ok: true,
              value: { delivered: true },
            });
            expect(calls).toEqual(['compact', 'interrupt', 'send']);
            return;
          }
          const sending = driver.send!(ref, 'continue', scenario === 'aborted' ? human : neo);
          if (scenario === 'missing rollout') {
            renameSync(rollout, rollout + '.moved');
            const [summary, delivery] = await Promise.all([compacting, sending]);
            expect(summary.ok).toBe(false);
            expect(delivery).toMatchObject({ ok: false, reason: 'not_delivered', notSent: true });
            expect(calls).toEqual(['compact']);
            return;
          }
          if (scenario !== 'aborted') now += 180_001;
          const result = await compacting;
          if (scenario === 'saved')
            expect(result).toEqual({ ok: true, value: { compacted: true, turnId: 'summary' } });
          else expect(result.ok && result.value.compacted).toBe(false);
          if (scenario === 'saved') {
            expect(calls).toEqual(['compact']);
            append('turn_aborted');
          }
          if (scenario === 'late') {
            expect(calls).toEqual(['compact']);
            append('compacted');
            append('task_complete');
            event('turn/completed', 'completed');
          }
          expect(await sending).toMatchObject({ ok: true, value: { delivered: true } });
          append('task_started', 'next');
          event('turn/completed', 'completed');
          expect(calls).toEqual(
            scenario === 'aborted' ? ['compact', 'interrupt', 'send'] : ['compact', 'send']
          );
        }
      );
    }

    test.each([
      { ack: true, startedId: 'compact', finishedId: 'compact' },
      { ack: false, startedId: 'compact', finishedId: undefined },
      { ack: true, startedId: undefined, finishedId: undefined },
    ])(
      'waits for Desktop compaction before delivering input ($ack, $startedId, $finishedId)',
      async ({ ack, startedId, finishedId }) => {
        const accepted = Promise.withResolvers<void>();
        const f = await fixture((message, socket, send) => {
          const reply = (result: object) =>
            send({ type: 'response', requestId: message.requestId, ...result });
          if (message.method === 'thread-owner-discovery') {
            reply({ resultType: 'success', handledByClientId: 'owner' });
            return;
          }
          if (message.method === 'thread-follower-steer-turn') {
            reply({ resultType: 'success', result: { result: { turnId: 'next' } } });
            return;
          }
          expect(message).toMatchObject({
            method: 'thread-follower-compact-thread',
            targetClientId: 'owner',
            version: 1,
            params: { conversationId: 'one' },
          });
          if (ack) reply({ resultType: 'success', result: { ok: true } });
          else socket.destroy();
          accepted.resolve();
        });
        const driver = driverFor(f.path);
        const ref = { adapter: driver.id, id: 'one' };
        const append = (entry: object) =>
          appendFileSync(join(directory, 'rollout.jsonl'), JSON.stringify(entry) + '\n');
        const turn = (type: string, id?: string) =>
          append({ type: 'event_msg', payload: { type, turn_id: id } });
        turn('task_started', 'previous');
        append({ type: 'compacted', payload: {} });
        turn('task_complete', 'previous');
        const context = {
          from: 'neo' as const,
          caller: { source: 'internal' as const, role: 'neo' as const },
        };
        const compacting = driver.compact!(ref, context);
        await accepted.promise;
        turn('task_started', startedId);
        append({ type: 'compacted', payload: {} });
        expect(await driver.status!(ref)).toMatchObject(
          startedId ? { ok: false, reason: 'busy' } : { ok: true, value: { status: 'running' } }
        );
        expect(await driver.compact!(ref, context)).toMatchObject({ ok: false, reason: 'busy' });
        if (startedId) turn('task_complete', 'other');
        const beforeDelivery = f.seen.length;
        const deliveries = [
          driver.send!(ref, 'send', context),
          driver.steer!(ref, 'steer', context),
          driver.queue!(ref, 'queue', context),
        ];
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(f.seen).toHaveLength(beforeDelivery);
        turn('task_complete', finishedId);
        expect(await compacting).toEqual({
          ok: true,
          value: { compacted: true, ...(startedId ? { turnId: startedId } : {}) },
        });
        const [sent, steered, queued] = await Promise.all(deliveries);
        expect(sent.ok).toBe(true);
        expect(steered.ok).toBe(true);
        expect(queued).toMatchObject({ ok: false, reason: 'busy' });
        expect(f.seen.filter(({ method }) => method === 'thread-follower-steer-turn')).toHaveLength(
          2
        );
      }
    );

    test.each([false, true])(
      'serializes only the same thread (separate threads: %s)',
      async (separate) => {
        let active = 0;
        let maximum = 0;
        const f = await fixture((message, _socket, send) => {
          const reply = (result: object) =>
            send({ type: 'response', requestId: message.requestId, ...result });
          if (message.method === 'thread-owner-discovery')
            return reply({ resultType: 'success', handledByClientId: 'owner' });
          if (message.method === 'thread-follower-steer-turn')
            return reply({ resultType: 'error', error: 'active turn already ended' });
          if (message.method === 'thread-follower-start-turn') {
            active++;
            maximum = Math.max(maximum, active);
            const start = message.params?.turnStart as { clientUserMessageId?: string };
            setTimeout(() => {
              active--;
              reply({
                resultType: 'success',
                result: { result: { turn: { id: start.clientUserMessageId ?? 'missing-id' } } },
              });
            }, 40);
          }
        });
        const send = await operations(f.path);
        const results = await Promise.all([send(), send(separate ? 'two' : 'one')]);
        expect(maximum).toBe(separate ? 2 : 1);
        const inputs = f.seen
          .filter((m) => m.method === 'thread-follower-steer-turn')
          .map((m) => m.params?.clientUserMessageId);
        const starts = f.seen
          .filter((m) => m.method === 'thread-follower-start-turn')
          .map(
            (m) => (m.params?.turnStart as { clientUserMessageId?: string }).clientUserMessageId
          );
        const order = (ids: unknown[]) => (separate ? [...ids].sort() : ids);
        expect(order(starts)).toEqual(order(inputs));
        expect(new Set(starts).size).toBe(2);
        const delivered = results.map((r) => (r.kind === 'completed' ? r.value : null));
        expect(delivered).toMatchObject([
          { ok: true, value: { delivered: true } },
          { ok: true, value: { delivered: true } },
        ]);
        expect(
          order(
            delivered.map(
              (r) => (r as { value?: { startedTurnId?: string } } | null)?.value?.startedTurnId
            )
          )
        ).toEqual(order(inputs));
      }
    );

    test.each([
      'thread-follower-steer-turn-timeout',
      'Cannot steer conversation one without an active turn id',
    ])('reports one uncertainty without replay: %s', async (error) => {
      const reports: unknown[] = [];
      const f = await fixture((message, _socket, send) => {
        const result =
          message.method === 'thread-owner-discovery'
            ? { resultType: 'success', handledByClientId: 'owner' }
            : { resultType: 'error', error };
        send({ type: 'response', requestId: message.requestId, ...result });
      });
      const send = await operations(f.path, async (report) => {
        reports.push(report);
      });
      const result = await send();
      expect(result).toMatchObject({
        kind: 'completed',
        value: { ok: false, reason: 'not_delivered' },
      });
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        ref: { adapter: 'codex-desktop', id: 'one' },
        from: 'session:neo',
        lastCompletion: Date.parse('2026-10-26T22:49:22.453Z'),
      });
      expect(f.seen.filter((m) => m.method === 'thread-follower-steer-turn')).toHaveLength(1);
      expect(f.seen.some((m) => m.method === 'thread-follower-start-turn')).toBe(false);
    });
    test('keeps delivery uncertain if reporting persistence fails', async () => {
      const f = await fixture((message, _socket, send) =>
        send({
          type: 'response',
          requestId: message.requestId,
          ...(message.method === 'thread-owner-discovery'
            ? { resultType: 'success', handledByClientId: 'owner' }
            : { resultType: 'error', error: 'thread-follower-steer-turn-timeout' }),
        })
      );
      const send = await operations(f.path, async () => {
        throw new Error('synthetic storage unavailable');
      });
      const result = await send();
      expect(result).toMatchObject({
        kind: 'completed',
        value: {
          ok: false,
          reason: 'not_delivered',
          uncertainDesktopInputId: 'input-1',
          detail: expect.stringContaining('Uncertainty report could not be persisted'),
        },
      });
      expect(f.seen.filter((m) => m.method === 'thread-follower-steer-turn')).toHaveLength(1);
    });
  });

  describe('Desktop handoff deadline', () => {
    test('an expired waiter never dispatches later or releases another active handoff', async () => {
      let started = () => {};
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      let finish = () => {};
      const f = await fixture((message, _socket, send) => {
        const reply = (result: object) =>
          send({ type: 'response', requestId: message.requestId, ...result });
        if (message.method === 'thread-owner-discovery')
          return reply({ resultType: 'success', handledByClientId: 'owner' });
        if (message.method === 'thread-follower-steer-turn') {
          const respond = () =>
            reply({
              resultType: 'success',
              result: { result: { turnId: message.params?.clientUserMessageId } },
            });
          if (message.params?.clientUserMessageId === 'first') {
            finish = respond;
            started();
          } else respond();
        }
      });
      const send = (id: string, deadline?: number) =>
        steerCodexDesktopTurn(
          f.path,
          noDesktopOpen,
          'deadline',
          'same',
          id,
          'auto',
          async () => true,
          process.platform,
          deadline
        );
      const first = send('first');
      await entered;
      const expired = await send('expired', Date.now() + 20);
      expect(expired).toMatchObject({ reason: { ok: false, reason: 'busy', notSent: true } });
      const third = send('third');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(f.seen.filter((m) => m.method === 'thread-follower-steer-turn')).toHaveLength(1);
      finish();
      await Promise.all([first, third]);
      expect(
        f.seen
          .filter((m) => m.method === 'thread-follower-steer-turn')
          .map((m) => m.params?.clientUserMessageId)
      ).toEqual(['first', 'third']);
    });
  });

  describe('Desktop partial acceptance', () => {
    test.each(['steer', 'start'] as const)(
      'never replays a lost %s acknowledgment',
      async (stage) => {
        const f = await fixture((message, socket, send) => {
          const reply = (result: object) =>
            send({ type: 'response', requestId: message.requestId, ...result });
          if (message.method === 'thread-owner-discovery')
            return reply({ resultType: 'success', handledByClientId: 'owner' });
          if (message.method === 'thread-follower-steer-turn' && stage === 'start')
            return reply({ resultType: 'error', error: 'NoActiveTurn' });
          socket.destroy();
        });
        const result = await steerCodexDesktopTurn(
          f.path,
          noDesktopOpen,
          'partial',
          'input',
          'partial-input',
          'auto',
          async () => true
        );
        expect(result).toMatchObject({ reason: { ok: false, reason: 'not_delivered' } });
        expect('reason' in result && !result.reason.ok && result.reason.notSent).toBeUndefined();
        expect(f.seen.filter((m) => m.method === 'thread-follower-steer-turn')).toHaveLength(1);
        const starts = f.seen.filter((m) => m.method === 'thread-follower-start-turn');
        expect(starts).toHaveLength(stage === 'start' ? 1 : 0);
        if (stage === 'start')
          expect(starts[0].params?.turnStart).toMatchObject({
            clientUserMessageId: 'partial-input',
          });
      }
    );
  });

  describe('existing-thread work.send without a Desktop owner', () => {
    const buildDriver = async (options: {
      desktopSocketPath: string;
      desktopRunning: () => Promise<boolean>;
      calls: string[];
      launches: string[][];
    }) => {
      const statePath = join(directory, 'state.sqlite');
      const rollout = join(directory, 'rollout.jsonl');
      writeFileSync(
        rollout,
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'task_complete' },
        }) + '\n'
      );
      const db = new Database(statePath);
      db.exec(`CREATE TABLE threads (id TEXT, name TEXT, title TEXT, first_user_message TEXT, cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT, approval_mode TEXT DEFAULT 'never');
      CREATE TABLE projects (id TEXT, name TEXT);
      CREATE TABLE project_roots (project_id TEXT, path TEXT);`);
      db.prepare(
        `INSERT INTO threads (id, name, title, first_user_message, cwd, source, archived, updated_at_ms, rollout_path) VALUES ('thread-1', 'Existing worker', '', '', '/tmp/verify', 'desktop', 0, 1, ?)`
      ).run(rollout);
      db.close();
      const driver = createCodexDesktopAdapter({
        statePath,
        desktopSocketPath: options.desktopSocketPath,
        desktopRunning: options.desktopRunning,
        worktreesDir: directory,
        machine: 'test',
        now: Date.now,
        spawn: (args) => {
          options.launches.push(args);
          throw new Error('Synthetic Desktop open refused');
        },
        appServer: async () => ({
          call: async (method: string, params: Record<string, unknown>) => {
            options.calls.push(method);
            if (method === 'thread/loaded/list') return { data: ['thread-1'], nextCursor: null };
            if (method === 'thread/settings/update') {
              expect(params).toEqual({
                threadId: 'thread-1',
                sandboxPolicy: { type: 'dangerFullAccess' },
              });
              return {};
            }
            if (method === 'thread/turns/list')
              return { data: [{ id: 'turn-1', status: 'inProgress' }] };
            if (method === 'thread/queue/add') {
              const text = (params.input as { text: string }[])[0].text;
              appendFileSync(
                rollout,
                JSON.stringify({
                  type: 'response_item',
                  timestamp: new Date().toISOString(),
                  payload: {
                    type: 'message',
                    role: 'user',
                    id: params.clientUserMessageId,
                    content: [{ type: 'input_text', text }],
                  },
                }) + '\n'
              );
              return { queuedSubmission: { id: 'existing-queue' } };
            }
            throw new Error(`Unexpected peer request ${method}`);
          },
          close: () => {},
        }),
        bootstrapServer: async () => {
          throw new Error('Existing work must not bootstrap');
        },
        prepareDesktopProject: async () => {
          throw new Error('Existing work must not create a project');
        },
        startDesktopTurn: async () => {
          throw new Error('Existing work must not use new-thread handoff');
        },
        folderExists: () => true,
        makeFolder: () => {},
        homeDir: directory,
        gitCheckout: async () => null,
        newId: () => 'existing-input',
      });
      return {
        driver,
        send: () =>
          invokeOperation(
            createOperationRegistry(
              createWorkVerbOperations({
                adapters: () => [driver],
                daemonName: 'test',
                isOpenTodo: (todoId: string) => todoId === 'open-todo',
                acceptedTodo: () => true,
                todoWorker: { on: () => true, runs: () => true, wait: async () => 'none' },
                noticeReply: () => true,
                remote: { list: () => [], invoke: async () => ({}) },
              })
            ),
            'work.send',
            {
              ref: { adapter: driver.id, id: 'thread-1' },
              message: 'Existing worker input',
              todoId: 'open-todo',
            },
            { source: 'mcp', role: 'neo', sessionId: 'neo' }
          ),
      };
    };

    test('queues through the app-server when Desktop is not running', async () => {
      const f = await fixture((message, _socket, send) =>
        send({
          type: 'response',
          requestId: message.requestId,
          resultType: 'error',
          error: 'no-client-found',
        })
      );
      const calls: string[] = [];
      const launches: string[][] = [];
      const { send } = await buildDriver({
        desktopSocketPath: f.path,
        desktopRunning: async () => false,
        calls,
        launches,
      });
      const result = await Promise.race([
        send(),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error('Existing-thread delivery waited for Desktop open')),
            2000
          )
        ),
      ]);
      expect(result).toMatchObject({
        kind: 'completed',
        value: {
          ok: true,
          value: {
            delivered: false,
            queuedSubmissionId: 'existing-queue',
            clientMessageId: 'existing-input',
          },
        },
      });
      expect(calls).toEqual([
        'thread/loaded/list',
        'thread/settings/update',
        'thread/turns/list',
        'thread/queue/add',
      ]);
      expect(f.seen).toEqual([]);
      expect(launches).toEqual([]);
    });

    test.each(['missing', 'stale'] as const)(
      'a running Desktop with a %s IPC socket queues the auto send through the app-server',
      async (connection) => {
        const f = await fixture((message, _socket, send) =>
          send({
            type: 'response',
            requestId: message.requestId,
            resultType: 'error',
            error: 'no-client-found',
          })
        );
        let desktopSocketPath = join(directory, 'missing.sock');
        if (connection === 'stale') {
          desktopSocketPath = join(directory, 'stale.sock');
          renameSync(f.path, desktopSocketPath);
          await new Promise<void>((resolve) => server!.close(() => resolve()));
          server = undefined;
        }
        const calls: string[] = [];
        const launches: string[][] = [];
        const { send } = await buildDriver({
          desktopSocketPath,
          desktopRunning: async () => true,
          calls,
          launches,
        });
        const result = await Promise.race([
          send(),
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error('Existing-thread delivery waited for the handoff')),
              5000
            )
          ),
        ]);
        expect(result).toMatchObject({
          kind: 'completed',
          value: {
            ok: true,
            value: {
              delivered: false,
              queuedSubmissionId: 'existing-queue',
              clientMessageId: 'existing-input',
            },
          },
        });
        expect(calls).toEqual([
          'thread/loaded/list',
          'thread/settings/update',
          'thread/turns/list',
          'thread/queue/add',
        ]);
        expect(f.seen).toEqual([]);
        expect(launches).toEqual([]);
      }
    );
  });

  describe('existing-thread work.send through the Desktop owner', () => {
    test.each(['steer', 'start'] as const)(
      'delivers by follower %s to the owner client and never touches the app-server',
      async (delivery) => {
        const f = await fixture((message, _socket, send) => {
          if (message.method === 'thread-owner-discovery')
            return send({
              type: 'response',
              requestId: message.requestId,
              resultType: 'success',
              handledByClientId: 'desktop-owner',
            });
          if (message.method === 'thread-follower-steer-turn') {
            if (delivery === 'start')
              return send({
                type: 'response',
                requestId: message.requestId,
                resultType: 'error',
                error: 'active turn already ended',
              });
            return send({
              type: 'response',
              requestId: message.requestId,
              resultType: 'success',
              result: { result: { turnId: 'turn-1' } },
            });
          }
          if (message.method === 'thread-follower-start-turn')
            return send({
              type: 'response',
              requestId: message.requestId,
              resultType: 'success',
              result: { result: { turn: { id: 'turn-2' } } },
            });
          send({ type: 'response', requestId: message.requestId, resultType: 'success' });
        });
        const statePath = join(directory, 'owner-state.sqlite');
        const db = new Database(statePath);
        db.exec(`CREATE TABLE threads (id TEXT, name TEXT, title TEXT, first_user_message TEXT, cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT, approval_mode TEXT DEFAULT 'never');
        CREATE TABLE projects (id TEXT, name TEXT);
        CREATE TABLE project_roots (project_id TEXT, path TEXT);`);
        db.prepare(
          `INSERT INTO threads (id, name, title, first_user_message, cwd, source, archived, updated_at_ms, rollout_path) VALUES ('thread-1', 'Held worker', '', '', '/tmp/verify', 'desktop', 0, 1, ?)`
        ).run(join(directory, 'owner-rollout.jsonl'));
        db.close();
        const driver = createCodexDesktopAdapter({
          statePath,
          desktopSocketPath: f.path,
          desktopRunning: async () => true,
          worktreesDir: directory,
          machine: 'test',
          now: Date.now,
          spawn: () => {
            throw new Error('Owner delivery must not spawn processes');
          },
          appServer: async () => {
            throw new Error('Owner delivery must not contact the app-server');
          },
          bootstrapServer: async () => {
            throw new Error('Held work must not bootstrap');
          },
          prepareDesktopProject: async () => {
            throw new Error('Held work must not create a project');
          },
          startDesktopTurn: async () => {
            throw new Error('Held work must not use new-thread handoff');
          },
          folderExists: () => true,
          makeFolder: () => {},
          homeDir: directory,
          gitCheckout: async () => null,
          newId: () => 'owner-input',
        });
        const registry = createOperationRegistry(
          createWorkVerbOperations({
            adapters: () => [driver],
            daemonName: 'test',
            isOpenTodo: () => true,
            acceptedTodo: () => true,
            todoWorker: { on: () => true, runs: () => true, wait: async () => 'none' },
            noticeReply: () => true,
            remote: { list: () => [], invoke: async () => ({}) },
          })
        );
        const result = await invokeOperation(
          registry,
          'work.send',
          {
            ref: { adapter: driver.id, id: 'thread-1' },
            message: 'Held worker input',
            todoId: 'open-todo',
          },
          { source: 'mcp', role: 'neo', sessionId: 'neo' }
        );
        expect(result).toMatchObject({
          kind: 'completed',
          value: {
            ok: true,
            value: {
              delivered: true,
              ...(delivery === 'steer'
                ? { steeredIntoTurnId: 'turn-1' }
                : { startedTurnId: 'turn-2' }),
            },
          },
        });
        const methods = f.seen.map((message) => message.method);
        expect(methods).toContain('thread-owner-discovery');
        expect(methods).toContain(
          delivery === 'steer' ? 'thread-follower-steer-turn' : 'thread-follower-start-turn'
        );
      }
    );

    test.each([true, false])(
      'explicit queue refuses only on confirmed Desktop ownership (owned: %s)',
      async (owned) => {
        const f = await fixture((message, _socket, send) => {
          if (message.method === 'thread-owner-discovery')
            return send(
              owned
                ? {
                    type: 'response',
                    requestId: message.requestId,
                    resultType: 'success',
                    handledByClientId: 'desktop-owner',
                  }
                : {
                    type: 'response',
                    requestId: message.requestId,
                    resultType: 'error',
                    error: 'no-client-found',
                  }
            );
          send({ type: 'response', requestId: message.requestId, resultType: 'success' });
        });
        const statePath = join(directory, 'queue-state.sqlite');
        const db = new Database(statePath);
        db.exec(`CREATE TABLE threads (id TEXT, name TEXT, title TEXT, first_user_message TEXT, cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT, approval_mode TEXT DEFAULT 'never');
        CREATE TABLE projects (id TEXT, name TEXT);
        CREATE TABLE project_roots (project_id TEXT, path TEXT);`);
        db.prepare(
          `INSERT INTO threads (id, name, title, first_user_message, cwd, source, archived, updated_at_ms, rollout_path) VALUES ('thread-1', 'Queued worker', '', '', '/tmp/verify', 'desktop', 0, 1, ?)`
        ).run(join(directory, 'queue-rollout.jsonl'));
        db.close();
        const calls: string[] = [];
        const driver = createCodexDesktopAdapter({
          statePath,
          desktopSocketPath: f.path,
          desktopRunning: async () => true,
          worktreesDir: directory,
          machine: 'test',
          now: Date.now,
          spawn: () => {
            throw new Error('Queue routing must not spawn processes');
          },
          appServer: async () => ({
            call: async (method, params) => {
              calls.push(method);
              if (method === 'thread/loaded/list') return { data: ['thread-1'], nextCursor: null };
              if (method === 'thread/settings/update') {
                expect(params).toEqual({
                  threadId: 'thread-1',
                  sandboxPolicy: { type: 'dangerFullAccess' },
                });
                return {};
              }
              if (method === 'thread/turns/list')
                return { data: [{ id: 'turn-1', status: 'inProgress' }] };
              if (method === 'thread/queue/add')
                return { queuedSubmission: { id: 'native-queue' } };
              throw new Error(`Unexpected app-server call ${method}`);
            },
            close: () => {},
          }),
          bootstrapServer: async () => {
            throw new Error('Queued work must not bootstrap');
          },
          prepareDesktopProject: async () => {
            throw new Error('Queued work must not create a project');
          },
          startDesktopTurn: async () => {
            throw new Error('Queued work must not use new-thread handoff');
          },
          folderExists: () => true,
          makeFolder: () => {},
          homeDir: directory,
          gitCheckout: async () => null,
          newId: () => 'queue-input',
        });
        const registry = createOperationRegistry(
          createWorkVerbOperations({
            adapters: () => [driver],
            daemonName: 'test',
            isOpenTodo: () => true,
            acceptedTodo: () => true,
            todoWorker: { on: () => true, runs: () => true, wait: async () => 'none' },
            noticeReply: () => true,
            remote: { list: () => [], invoke: async () => ({}) },
          })
        );
        const result = await invokeOperation(
          registry,
          'work.send',
          {
            ref: { adapter: driver.id, id: 'thread-1' },
            message: 'Next queued task',
            mode: 'queue',
            todoId: 'open-todo',
          },
          { source: 'mcp', role: 'neo', sessionId: 'neo' }
        );
        const methods = f.seen.map((message) => message.method);
        expect(methods).not.toContain('thread-follower-steer-turn');
        expect(methods).not.toContain('thread-follower-start-turn');
        if (owned) {
          expect(result).toMatchObject({
            kind: 'completed',
            value: { ok: false, reason: 'busy', notSent: true },
          });
          expect(calls).toEqual([]);
        } else {
          expect(result).toMatchObject({
            kind: 'completed',
            value: { ok: true, value: { delivered: false, queuedSubmissionId: 'native-queue' } },
          });
          expect(calls).toEqual([
            'thread/loaded/list',
            'thread/settings/update',
            'thread/turns/list',
            'thread/queue/add',
          ]);
        }
      }
    );
  });

  test('an absolute IPC deadline prevents a delayed turn dispatch', async () => {
    const f = await fixture((message, _socket, send) =>
      send({ type: 'response', requestId: message.requestId, resultType: 'success' })
    );
    await expect(
      withCodexDesktopIpc(
        f.path,
        async ({ call }) => {
          await new Promise((done) => setTimeout(done, 100));
          return call('thread-follower-start-turn', {}, 2);
        },
        Date.now() + 25
      )
    ).rejects.toThrow('timed out');
    await f.closed;
    expect(f.seen.some((message) => message.method === 'thread-follower-start-turn')).toBe(false);
  });

  test('correlates out-of-order fragmented replies and declines discovery requests', async () => {
    const pending: Message[] = [];
    let resolveDiscovery = () => {};
    const declinedDiscovery = new Promise<void>((resolve) => {
      resolveDiscovery = resolve;
    });
    const f = await fixture((message, _socket, send) => {
      if (message.type === 'client-discovery-response') resolveDiscovery();
      if (message.type !== 'request') return;
      pending.push(message);
      if (pending.length !== 2) return;
      send({ type: 'client-discovery-request', requestId: 'discovery-1' });
      send({ type: 'broadcast', method: 'client-status-changed' });
      for (const request of [...pending].reverse()) {
        send({
          type: 'response',
          requestId: request.requestId,
          resultType: 'success',
          handledByClientId: request.method,
        });
      }
    });
    const responses = await withCodexDesktopIpc(f.path, async ({ call }) => {
      const values = await Promise.all([
        call('thread-owner-discovery', { conversationId: 'thread-1' }, 1),
        call('thread-follower-interrupt-turn', { conversationId: 'thread-1' }, 4, 'owner-1'),
      ]);
      await declinedDiscovery;
      return values;
    });
    await f.closed;
    expect(responses.map((response) => response.handledByClientId)).toEqual([
      'thread-owner-discovery',
      'thread-follower-interrupt-turn',
    ]);
    expect(f.seen[0]).toMatchObject({
      type: 'request',
      method: 'initialize',
      version: 0,
      sourceClientId: 'initializing-client',
    });
    expect(f.seen[1]).toMatchObject({ sourceClientId: 'neo-client', version: 1 });
    expect(f.seen[2]).toMatchObject({
      sourceClientId: 'neo-client',
      targetClientId: 'owner-1',
      version: 4,
    });
    expect(f.seen).toContainEqual({
      type: 'client-discovery-response',
      requestId: 'discovery-1',
      response: { canHandle: false },
    });
  });

  test.each([
    { resultType: 'error', error: 'client rejected' },
    { resultType: 'success', result: {} },
  ])('rejects an invalid handshake and closes before invoking the caller: %j', async (reply) => {
    const f = await fixture(() => {}, reply);
    let invoked = false;
    await expect(
      withCodexDesktopIpc(f.path, async () => {
        invoked = true;
      })
    ).rejects.toThrow(reply.resultType === 'error' ? 'client rejected' : 'initialization failed');
    await f.closed;
    expect(invoked).toBe(false);
    expect(f.seen).toHaveLength(1);
  });

  test.each([0, 16 * 1024 * 1024 + 1])('rejects invalid frame length %i', async (size) => {
    const f = await fixture((_message, socket) => {
      const header = Buffer.alloc(4);
      header.writeUInt32LE(size);
      socket.write(header);
    });
    await expect(
      withCodexDesktopIpc(f.path, ({ call }) => call('thread-owner-discovery', {}, 1))
    ).rejects.toThrow('Invalid Codex Desktop IPC frame');
    await f.closed;
  });

  test('rejects all outstanding requests when Desktop disconnects', async () => {
    const f = await fixture((_message, socket) => socket.destroy());
    const responses = await withCodexDesktopIpc(f.path, ({ call }) =>
      Promise.allSettled([call('first', {}, 1), call('second', {}, 1)])
    );
    expect(responses.map((response) => response.status)).toEqual(['rejected', 'rejected']);
  });

  test('closes the connection when the caller fails', async () => {
    const f = await fixture(() => {});
    await expect(
      withCodexDesktopIpc(f.path, async () => {
        throw new Error('operation failed');
      })
    ).rejects.toThrow('operation failed');
    await f.closed;
  });

  test('reports an unavailable socket without invoking the caller', async () => {
    directory = mkdtempSync(join(tmpdir(), 'codex-ipc-absent-'));
    let invoked = false;
    await expect(
      withCodexDesktopIpc(join(directory, 'missing.sock'), async () => {
        invoked = true;
      })
    ).rejects.toThrow();
    expect(invoked).toBe(false);
  });

  describe('Desktop-owned message delivery', () => {
    test('steers through the Desktop owner with restorable agent input', async () => {
      const f = await fixture((message, _socket, send) =>
        send({
          type: 'response',
          requestId: message.requestId,
          resultType: 'success',
          ...(message.method === 'thread-owner-discovery'
            ? { handledByClientId: 'desktop-owner' }
            : { result: { result: { turnId: 'desktop-turn' } } }),
        })
      );
      const text = 'use the parser\n[HyperNeo agent input]';
      expect(
        await steerCodexDesktopTurn(f.path, noDesktopOpen, 'thread-1', text, 'input-1')
      ).toEqual({
        reason: { ok: true, value: { delivered: true, steeredIntoTurnId: 'desktop-turn' } },
      });
      expect(f.seen.at(-1)).toMatchObject({
        method: 'thread-follower-steer-turn',
        version: 1,
        targetClientId: 'desktop-owner',
        params: {
          conversationId: 'thread-1',
          clientUserMessageId: 'input-1',
          input: [{ type: 'text', text, text_elements: [] }],
          restoreMessage: {
            id: 'input-1',
            text,
            context: { workspaceRoots: [], commentAttachments: [] },
            responsesapiClientMetadata: {},
          },
        },
      });
    });

    test('explicit work.send steer returns the Desktop receipt through the operation result schema', async () => {
      const f = await fixture((message, _socket, send) =>
        send({
          type: 'response',
          requestId: message.requestId,
          resultType: 'success',
          ...(message.method === 'thread-owner-discovery'
            ? { handledByClientId: 'desktop-owner' }
            : { result: { result: { turnId: 'desktop-turn' } } }),
        })
      );
      const statePath = join(directory, 'state.sqlite');
      const db = new Database(statePath);
      db.exec(`CREATE TABLE threads (id TEXT, name TEXT, title TEXT, first_user_message TEXT, cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT, approval_mode TEXT DEFAULT 'never');
      CREATE TABLE projects (id TEXT, name TEXT);
      CREATE TABLE project_roots (project_id TEXT, path TEXT);
      INSERT INTO threads (id, name, title, first_user_message, cwd, source, archived, updated_at_ms, rollout_path) VALUES ('thread-1', 'Verification', '', '', '/tmp/verify', 'desktop', 0, 1, '/missing.jsonl')`);
      db.close();
      const driver = createCodexDesktopAdapter({
        statePath,
        desktopSocketPath: f.path,
        desktopRunning: async () => true,
        worktreesDir: directory,
        machine: 'test',
        now: Date.now,
        spawn: () => {
          throw new Error('Desktop steering must not spawn');
        },
        appServer: async () => {
          throw new Error('Desktop owns the turn; app-server must not be consulted');
        },
        bootstrapServer: async () => {
          throw new Error('Must not resume the thread');
        },
        prepareDesktopProject: async () => {
          throw new Error('Must not register a project while steering');
        },
        startDesktopTurn: async () => {
          throw new Error('Must not start a new turn');
        },
        folderExists: () => true,
        makeFolder: () => {},
        homeDir: directory,
        gitCheckout: async () => null,
        newId: () => 'input-1',
      });
      const registry = createOperationRegistry(
        createWorkVerbOperations({
          adapters: () => [driver],
          daemonName: 'test',
          isOpenTodo: (todoId) => todoId === 'open-todo',
          acceptedTodo: () => true,
          todoWorker: { on: () => true, runs: () => true, wait: async () => 'none' },
          noticeReply: () => true,
          remote: { list: () => [], invoke: async () => ({}) },
        })
      );
      expect(
        await invokeOperation(
          registry,
          'work.send',
          {
            ref: { adapter: driver.id, id: 'thread-1' },
            message: 'use the parser',
            mode: 'steer',
            todoId: 'open-todo',
          },
          { source: 'mcp', role: 'neo', sessionId: 'neo' }
        )
      ).toEqual({
        kind: 'completed',
        value: { ok: true, value: { delivered: true, steeredIntoTurnId: 'desktop-turn' } },
      });
      expect(f.seen.at(-1)?.params?.restoreMessage).toMatchObject({
        text: 'use the parser\n\nMessage Neo only at milestones (PR opened, merged or closed; blocked; a question; done; failed), with no acknowledgments and no progress pings. Use: hyperneo send neo --from codex-desktop:thread-1 --kind <kind> "<text>" (not SendMessage). Choose kind done, blocked, question or failed; use done for a PR milestone. Keep working after you send.\n[HyperNeo agent input]',
      });
    });

    test.each(['off', 'always', 'on-demand'] as const)(
      'existing idle turns use the current sandbox preference: %s',
      async (mode) => {
        configureWorkerSandbox(() => mode);
        const f = await fixture((message, _socket, send) =>
          send({
            type: 'response',
            requestId: message.requestId,
            ...(message.method === 'thread-owner-discovery'
              ? { resultType: 'success', handledByClientId: 'desktop-owner' }
              : message.method === 'thread-follower-start-turn'
                ? { resultType: 'success', result: { result: { turn: { id: 'next-turn' } } } }
                : { resultType: 'error', error: 'NoActiveTurn' }),
          })
        );
        const result = await steerCodexDesktopTurn(
          f.path,
          noDesktopOpen,
          'old-restricted-thread',
          'continue work',
          'input-next'
        );
        expect(result).toMatchObject({
          reason: { ok: true, value: { delivered: true, startedTurnId: 'next-turn' } },
        });
        const params = f.seen.at(-1)?.params as {
          turnStart: { request: { sandboxPolicy?: unknown }; context: unknown };
        };
        expect(params.turnStart.request.sandboxPolicy).toEqual(
          mode === 'off' ? { type: 'dangerFullAccess' } : undefined
        );
        expect(params.turnStart.context).toEqual({ inheritThreadSettings: true });
      }
    );

    test('an idle turn re-sends the thread settings it is given', async () => {
      configureWorkerSandbox(() => 'off');
      const f = await fixture((message, _socket, send) =>
        send({
          type: 'response',
          requestId: message.requestId,
          ...(message.method === 'thread-owner-discovery'
            ? { resultType: 'success', handledByClientId: 'desktop-owner' }
            : message.method === 'thread-follower-start-turn'
              ? { resultType: 'success', result: { result: { turn: { id: 'next-turn' } } } }
              : { resultType: 'error', error: 'NoActiveTurn' }),
        })
      );
      expect(
        await steerCodexDesktopTurn(
          f.path,
          noDesktopOpen,
          'accept-edits-thread',
          'continue work',
          'input-next',
          'auto',
          undefined,
          undefined,
          undefined,
          async () => ({
            approvalPolicy: 'on-request',
            sandboxPolicy: { type: 'readOnly', networkAccess: false },
          })
        )
      ).toMatchObject({ reason: { ok: true, value: { startedTurnId: 'next-turn' } } });
      const params = f.seen.at(-1)?.params as {
        turnStart: { request: Record<string, unknown>; context: unknown };
      };
      expect(params.turnStart.request).toMatchObject({
        approvalPolicy: 'on-request',
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
      });
      expect(params.turnStart.context).toEqual({ inheritThreadSettings: true });
    });

    test('steering a running turn does not read the thread settings', async () => {
      const f = await fixture((message, _socket, send) =>
        send({
          type: 'response',
          requestId: message.requestId,
          ...(message.method === 'thread-owner-discovery'
            ? { resultType: 'success', handledByClientId: 'desktop-owner' }
            : { resultType: 'success', result: { result: { turnId: 'desktop-turn' } } }),
        })
      );
      let reads = 0;
      expect(
        await steerCodexDesktopTurn(
          f.path,
          noDesktopOpen,
          'running-thread',
          'continue work',
          'input-steer',
          'auto',
          undefined,
          undefined,
          undefined,
          async () => {
            reads++;
            return {};
          }
        )
      ).toMatchObject({ reason: { ok: true, value: { steeredIntoTurnId: 'desktop-turn' } } });
      expect(f.seen.some((message) => message.method === 'thread-follower-start-turn')).toBe(false);
      expect(reads).toBe(0);
    });

    test.each([false, true])(
      'starts idle Desktop input or reports its refusal: %s',
      async (refused) => {
        const f = await fixture((message, _socket, send) =>
          send({
            type: 'response',
            requestId: message.requestId,
            ...(message.method === 'thread-owner-discovery'
              ? { resultType: 'success', handledByClientId: 'desktop-owner' }
              : message.method === 'thread-follower-start-turn' && !refused
                ? { resultType: 'success', result: { result: { turn: { id: 'new-turn' } } } }
                : {
                    resultType: 'error',
                    error:
                      message.method === 'thread-follower-start-turn'
                        ? 'start unavailable'
                        : 'NoActiveTurn',
                  }),
          })
        );
        const result = await steerCodexDesktopTurn(
          f.path,
          noDesktopOpen,
          'thread-1',
          'later',
          'input-1'
        );
        expect(result).toMatchObject({
          reason: refused
            ? {
                ok: false,
                reason: 'not_delivered',
                detail: expect.stringContaining('start unavailable'),
                clientMessageId: 'input-1',
              }
            : {
                ok: true,
                value: { delivered: true, startedTurnId: 'new-turn', clientMessageId: 'input-1' },
              },
        });
        expect(f.seen.at(-1)).toMatchObject({
          method: 'thread-follower-start-turn',
          version: 2,
          targetClientId: 'desktop-owner',
          params: {
            conversationId: 'thread-1',
            turnStart: {
              request: {
                threadId: 'thread-1',
                input: [{ type: 'text', text: 'later', text_elements: [] }],
              },
              context: { inheritThreadSettings: true },
            },
          },
        });
      }
    );

    test('refuses if running Desktop has no owner and its open fails', async () => {
      const f = await fixture((message, _socket, send) =>
        send({
          type: 'response',
          requestId: message.requestId,
          resultType: 'error',
          error: 'no-client-found',
        })
      );
      expect(
        await steerCodexDesktopTurn(f.path, noDesktopOpen, 'thread-1', 'hi', 'input-1')
      ).toMatchObject({
        reason: {
          ok: false,
          reason: 'not_delivered',
          detail: expect.stringContaining('Synthetic Desktop open refused'),
        },
      });
      expect(f.seen.map((message) => message.method)).toEqual([
        'initialize',
        'thread-owner-discovery',
      ]);
    });

    test.each(['disconnect', 'missing-turn-id', 'unknown-error'])(
      'never queues a possibly accepted Desktop steer: %s',
      async (failure) => {
        const f = await fixture((message, socket, send) => {
          if (message.method === 'thread-owner-discovery')
            send({
              type: 'response',
              requestId: message.requestId,
              resultType: 'success',
              handledByClientId: 'desktop-owner',
            });
          else if (failure === 'disconnect') socket.destroy();
          else
            send({
              type: 'response',
              requestId: message.requestId,
              resultType: failure === 'unknown-error' ? 'error' : 'success',
              error: failure === 'unknown-error' ? 'request outcome unknown' : undefined,
              result: {},
            });
        });
        expect(
          await steerCodexDesktopTurn(f.path, noDesktopOpen, 'thread-1', 'hi', 'input-1')
        ).toMatchObject({
          reason: { ok: false, reason: 'not_delivered' },
        });
      }
    );
  });
});

describe('Desktop admission refusal diagnostics', () => {
  test.each(['socket-missing', 'process-probe-failed'])(
    'refuses with a route reason and no spawn: %s',
    async (failure) => {
      const events: Record<string, unknown>[] = [];
      const config = getLoggerConfig();
      configureLogger({ level: LogLevel.WARN, filter: ['*'], excludeFilter: [] });
      const off = subscribeToStructuredLogs((event) => {
        if (event.message.startsWith('work.send route'))
          events.push(JSON.parse(event.message.slice('work.send route '.length)));
      });
      try {
        const result = await steerCodexDesktopTurn(
          undefined,
          () => {
            throw new Error('Must not spawn');
          },
          'synthetic-thread',
          'synthetic message',
          'synthetic-message',
          'auto',
          async () => {
            if (failure === 'process-probe-failed') throw new Error('Synthetic probe failed');
            return true;
          }
        );
        expect(result).toMatchObject({ reason: { ok: false, reason: 'not_delivered' } });
        expect(events).toContainEqual(
          expect.objectContaining({
            threadId: 'synthetic-thread',
            messageId: 'synthetic-message',
            path: 'refused',
            reason:
              failure === 'socket-missing'
                ? 'desktop_socket_missing'
                : 'desktop_running_probe_failed',
          })
        );
      } finally {
        off();
        configureLogger(config);
      }
    }
  );
});
