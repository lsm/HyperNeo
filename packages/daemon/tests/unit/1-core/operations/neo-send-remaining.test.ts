import { expect, mock, test } from 'bun:test';
import type { MessageHub } from '@hyperneo/shared';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { runSessionCommand } from '../../../../../cli/src/session-cli.ts';
import {
  InternalEventBus,
  type DaemonInternalEventMap,
} from '../../../../src/lib/internal-event-bus.ts';
import { createSendMessageOperation } from '../../../../src/lib/messaging/message-send.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';
import type { SessionManager } from '../../../../src/lib/session/session-manager.ts';
import { neoPlanCheckWrites } from '../../../../src/storage/repositories/neo-plan-check-worker.ts';
import { neoTodoRunnerWrites } from '../../../../src/storage/repositories/neo-todo-runner-state.ts';
import { createTestDb } from '../../../helpers/database.ts';
import { createNeoService } from '../../helpers/neo-service.ts';

test('a command worker closes its todo with the command the daemon asks it to run', async () => {
  const db = await createTestDb();
  const service = createNeoService(
    db,
    { getOperationRegistry: () => createOperationRegistry([]) } as unknown as SessionManager,
    { event: mock(() => {}) } as unknown as MessageHub,
    new InternalEventBus<DaemonInternalEventMap>()
  );
  const dir = await mkdtemp(join(tmpdir(), 'send-remaining-'));
  const door = join(dir, 'door.sock');
  await writeFile(join(dir, 'local-rpc.credential'), 'a'.repeat(43), { mode: 0o600 });
  const registry = createOperationRegistry([
    createSendMessageOperation(
      db.getJobQueueRepo(),
      () => 'active',
      undefined,
      undefined,
      undefined,
      undefined,
      (id) => id === 'neo',
      (...args) => service.handleWorkerQuestion(...args)
    ),
  ]);
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', async () => {
      const { sender, name, input } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const outcome = await invokeOperation(registry, name, input, {
        source: 'mcp',
        sessionId: sender,
      });
      response.end(JSON.stringify(outcome));
    });
  });
  await new Promise<void>((resolve) => server.listen(door, resolve));
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    service.repo.reserveBinding({ sessionId: 'neo', projectId: null, kind: 'neo' });
    service.todos.openMatter({
      id: 'ask',
      sessionId: 'neo',
      projectId: null,
      originMessageId: null,
      title: 'Ship',
      request: 'Ship',
      createdAt: 1,
    });
    const todo = service.todos.addTodo(
      'todo',
      'ask',
      {
        approvedAt: 1,
        title: 'Build',
        doneWhen: 'Merged',
        instruction: 'Ship it',
        check: null,
        named: null,
      },
      1
    );
    service.todoSessions.claimWorker({ adapter: 'claude-desktop', id: 'w1' }, todo.id);
    service.todos.updateTodo(todo, { state: 'doing', startedAt: 2 }, 2);
    const close = () =>
      db.gateway.run(neoTodoRunnerWrites, {
        method: 'recompute',
        args: [todo.id, null, { state: 'done' }, Date.now(), { state: 'no_opinion' }],
      }) as Promise<ReturnType<InstanceType<typeof neoTodoRunnerWrites.Repository>['recompute']>>;

    const asked = (await close()).remaining!;
    expect(asked.message).not.toContain('message.send');
    const command = asked.message.match(/hyperneo send <Neo id> (--remaining) '(\{.*?\})'/)!;
    expect(command).not.toBeNull();
    await db.gateway.run(neoPlanCheckWrites, {
      method: 'recordAsked',
      args: [todo.id, { ...asked.asked, at: Date.now() - 1, input: null }],
    });

    const env = { HYPERNEO_SESSION_DOOR: door };
    const send = (json: string) =>
      runSessionCommand(
        ['send', 'neo', '--from', 'claude-desktop:w1', command[1], json, 'All done'],
        env
      );
    expect(await send('{"todoId":"todo"}')).toBe(1);
    expect(errors.mock.calls.flat().join(' ')).toContain('items');
    expect((await close()).todo?.state).toBe('doing');
    expect(await send(command[2])).toBe(0);
    expect((await close()).todo?.state).toBe('done');
  } finally {
    output.mockRestore();
    errors.mockRestore();
    server.close();
    service.dispose();
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
