import { describe, expect, it } from 'vitest';
import type { Database } from '../../../../src/storage/sqlite-compat.ts';
import type { WorkAdapter } from '../../../../src/lib/drivers/types.ts';
import type { OperationDefinition } from '../../../../src/lib/operations/registry.ts';
import {
  createDaemonExtensionsOperation,
  DaemonExtensions,
} from '../../../../src/lib/extensions/contract.ts';

const db = { name: 'db' } as unknown as Database;
const context = {} as never;

describe('DaemonExtensions', () => {
  it('runs each slot of a registered extension in registration order', async () => {
    const calls: string[] = [];
    const extensions = new DaemonExtensions(db);
    const operation = { name: 'a.read' } as unknown as OperationDefinition;
    const adapter = { id: 'b-adapter' } as unknown as WorkAdapter;
    extensions.register({
      id: 'a',
      schema: (database) => calls.push(`schema a ${database === db}`),
      operations: () => [operation],
      start: () => void calls.push('start a'),
      stop: () => void calls.push('stop a'),
    });
    extensions.register({
      id: 'b',
      adapters: () => [adapter],
      webRoutes: [{ path: '/b', label: 'B' }],
      start: () => void calls.push('start b'),
      stop: () => void calls.push('stop b'),
    });
    await extensions.start();
    await extensions.stop();
    expect(calls).toEqual(['schema a true', 'start a', 'start b', 'stop b', 'stop a']);
    expect(extensions.operations(context)).toEqual([operation]);
    expect(extensions.adapters({ searchChats: async () => [] })).toEqual([adapter]);
    expect(extensions.manifest()).toEqual({
      extensions: [
        { id: 'a', webRoutes: [] },
        { id: 'b', webRoutes: [{ path: '/b', label: 'B' }] },
      ],
    });
  });
});

describe('DaemonExtensions.describe', () => {
  it('adds the notes of each extension to the operations it names and leaves the rest alone', () => {
    const find = { name: 'work.find', description: 'Find work.' } as unknown as OperationDefinition;
    const send = { name: 'work.send', description: 'Send.' } as unknown as OperationDefinition;
    const extensions = new DaemonExtensions(db);
    expect(extensions.describe([find, send])).toEqual([find, send]);
    extensions.register({ id: 'a', operationNotes: { 'work.find': 'A note.' } });
    extensions.register({ id: 'b', operationNotes: { 'work.find': 'B note.' } });
    expect(extensions.describe([find, send]).map((entry) => entry.description)).toEqual([
      'Find work.\nA note.\nB note.',
      'Send.',
    ]);
  });
});

describe('DaemonExtensions.completedJobMaxAgesMs', () => {
  it('joins the retention every extension registers for its own queues', () => {
    const extensions = new DaemonExtensions(db);
    expect(extensions.completedJobMaxAgesMs()).toEqual({});
    extensions.register({ id: 'a', completedJobMaxAgesMs: { 'a.scan': 1 } });
    extensions.register({ id: 'b', completedJobMaxAgesMs: { 'b.scan': 2 } });
    expect(extensions.completedJobMaxAgesMs()).toEqual({ 'a.scan': 1, 'b.scan': 2 });
  });
});

describe('DaemonExtensions.stop', () => {
  it('stops every extension and reports the ones that failed', async () => {
    const stopped: string[] = [];
    const failure = new Error('stop failed');
    const extensions = new DaemonExtensions(db);
    extensions.register({ id: 'a', stop: () => void stopped.push('a') });
    extensions.register({
      id: 'b',
      stop: () => {
        throw failure;
      },
    });
    extensions.register({ id: 'c', stop: () => void stopped.push('c') });
    expect(await extensions.stop()).toEqual([{ id: 'b', error: failure }]);
    expect(stopped).toEqual(['c', 'a']);
  });
});

describe('DaemonExtensions.stop timing', () => {
  it('runs the last extension stop hook up to its first await before stop returns', async () => {
    let flagged = false;
    const extensions = new DaemonExtensions(db);
    extensions.register({ id: 'core' });
    extensions.register({
      id: 'space',
      stop: async () => {
        flagged = true;
        await Promise.resolve();
      },
    });
    const stopping = extensions.stop();
    expect(flagged).toBe(true);
    expect(await stopping).toEqual([]);
  });
});

describe('DaemonExtensions.sessions', () => {
  it('has no hooks without an extension', () => {
    expect(new DaemonExtensions(db).sessions).toEqual({});
  });

  it('fills the object sessions already hold once each extension is set up', async () => {
    const extensions = new DaemonExtensions(db);
    const held = extensions.sessions;
    const deps = { name: 'deps' } as never;
    const core = { name: 'core' } as never;
    const seen: unknown[] = [];
    const policy = () => ({ role: 'r', owner: 'o', isWorkflowWorker: false });
    const sessionSpaceId = () => 'space-1';
    extensions.register({ id: 'bare' });
    extensions.register({
      id: 'a',
      setup: async (...args) => {
        seen.push(args);
        return { policy };
      },
    });
    extensions.register({ id: 'b', setup: async () => ({ sessionSpaceId }) });
    expect(held).toEqual({});
    await extensions.setup(deps, core);
    expect(held).toEqual({ policy, sessionSpaceId });
    expect(seen).toEqual([[deps, core]]);
  });
});

describe('DaemonExtensions contributions', () => {
  it('has nothing to add without an extension', async () => {
    const extensions = new DaemonExtensions(db);
    expect(extensions.liveQueries().size).toBe(0);
    expect(extensions.clientEvents()).toEqual([]);
    expect(extensions.skills()).toEqual([]);
    expect(extensions.externalEvents).toBeUndefined();
    expect(extensions.captureMailboxAdmission({} as never)).toBeUndefined();
    expect(extensions.services()).toEqual({});
    await extensions.ready();
    await extensions.flushLogs();
  });

  it('collects what each extension adds', () => {
    const extensions = new DaemonExtensions(db);
    const query = { sql: 'SELECT 1' } as never;
    const event = { event: 'a.made' } as never;
    const skill = { name: 'a-skill' } as never;
    const externalEvents = { store: {} } as never;
    const admission = () => 'admit' as const;
    extensions.register({ id: 'bare', captureMailboxAdmission: () => undefined });
    extensions.register({
      id: 'a',
      liveQueries: new Map([['a.query', query]]),
      clientEvents: [event],
      skills: [skill],
      externalEvents,
      captureMailboxAdmission: () => admission,
      services: () => ({ spaceManager: 'manager' }) as never,
    });
    expect([...extensions.liveQueries()]).toEqual([['a.query', query]]);
    expect(extensions.clientEvents()).toEqual([event]);
    expect(extensions.skills()).toEqual([skill]);
    expect(extensions.externalEvents).toBe(externalEvents);
    expect(extensions.captureMailboxAdmission({} as never)).toBe(admission);
    expect(extensions.services()).toEqual({ spaceManager: 'manager' });
  });

  it('forwards logs, finished operations and the later shutdown steps', async () => {
    const calls: unknown[] = [];
    const extensions = new DaemonExtensions(db);
    extensions.register({ id: 'bare' });
    extensions.register({
      id: 'a',
      logs: {
        capture: (event) => calls.push(['log', event]),
        flush: async () => void calls.push('flush'),
      },
      connect: (operations) => calls.push(['connect', operations]),
      ready: async () => calls.push('ready'),
      stopSessions: () => void calls.push('stopSessions'),
      dispose: () => void calls.push('dispose'),
    });
    const event = { level: 'warn' } as never;
    extensions.captureLog(event);
    await extensions.flushLogs();
    extensions.connect([]);
    await extensions.ready();
    await extensions.stopSessions();
    await extensions.dispose();
    expect(calls).toEqual([
      ['log', event],
      'flush',
      ['connect', []],
      'ready',
      'stopSessions',
      'dispose',
    ]);
  });
});

describe('DaemonExtensions.adapters', () => {
  it('builds each extension adapter once with the host search and reuses it', () => {
    const searchChats = async () => [];
    const hosts: unknown[] = [];
    const extensions = new DaemonExtensions(db);
    extensions.register({
      id: 'space',
      adapters: (host) => {
        hosts.push(host.searchChats);
        return [{ id: 'space' } as unknown as WorkAdapter];
      },
    });
    const first = extensions.adapters({ searchChats });
    const second = extensions.adapters({ searchChats });
    expect(first.map((adapter) => adapter.id)).toEqual(['space']);
    expect(second[0]).toBe(first[0]);
    expect(hosts).toEqual([searchChats]);
  });
});

describe('createDaemonExtensionsOperation', () => {
  it('lists only the extensions loaded in this daemon', async () => {
    const extensions = new DaemonExtensions(db);
    extensions.register({ id: 'space' });
    const operation = createDaemonExtensionsOperation(extensions);
    expect(operation.name).toBe('daemon.extensions');
    expect(await operation.execute({}, { source: 'rpc' } as never)).toEqual({
      extensions: [{ id: 'space', webRoutes: [] }],
    });
    expect(operation.inputSchema.parse(undefined)).toEqual({});
  });
});
