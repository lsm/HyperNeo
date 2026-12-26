import { withTodoOperationWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { replyMessageBodyLength } from '../../../packages/daemon/src/lib/messaging/session-reply.ts';
import { WORK_MESSAGE_MAX } from '../../../packages/daemon/src/lib/drivers/work-operations.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';

const [runText] = process.argv.slice(2);
assert(runText);
const run = resolve(runText);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
mkdirSync(join(run, 'evidence'), { recursive: true });
const deliveries: Record<string, unknown>[] = [];
const evidence: Record<string, unknown> = {};
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const raw = app.db.getDatabase();
  const root = 'neo:10000000-0000-4000-8000-000000008713';
  const at = new Date().toISOString();
  await app.db.createSession({
    id: root,
    title: 'Synthetic worker message size limit',
    workspacePath: run,
    createdAt: at,
    lastActiveAt: at,
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0 },
  });
  new NeoRepository(raw).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  new NeoAskTodoRepository(raw).openMatter({
    id: 'size-ask',
    projectId: null,
    sessionId: root,
    originMessageId: 'neo-track:size-ask',
    title: 'Worker message size limit',
    sourcePlan: null, goal: false,
    request: 'Verify the 20,000-unit worker message boundary',
    createdAt: 1,
  });
  const sessions = new NeoTodoSessionRepository(raw);
  const registry = app.sessionManager.getOperationRegistry();
  app.sessionManager.setOperationRegistryProvider(
    () =>
      createOperationRegistry(
        registry.entries.map((operation) =>
          operation.name !== 'work.start'
            ? operation
            : {
                ...operation,
                execute: async (input, caller) => {
                  const request = input as Record<string, unknown>;
                  deliveries.push(request);
                  const inputId = await sessions.inputs.accept(
                    String(request.todoId),
                    caller.sessionId!,
                    { verb: 'start', adapter: String(request.adapter) },
                    String(request.message),
                    Date.now()
                  );
                  const ref = { adapter: String(request.adapter), id: `synthetic-worker-${deliveries.length}` };
                  const receipt = { executionId: ref.id, inputId };
                  await sessions.inputs.recordOutcome(inputId, { ref, receipt }, Date.now());
                  return {
                    ok: true,
                    value: {
                      ref,
                      receipt,
                      title: 'Synthetic worker',
                      place: { machine: 'synthetic', name: 'Proof', folder: run },
                      status: 'running',
                      lastActivityAt: Date.now(),
                    },
                  };
                },
              }
        )
      )
  );
  const handler = createOperationMcpHandler(
    () => app.sessionManager.getOperationRegistry(),
    () => ({ sessionId: root, role: 'neo' })
  );
  const startCjk = async (instruction: string) => {
    const reply = await handler({
      name: 'neo.todo.add',
      input: withTodoOperationWork('neo.todo.add', {
        plan: false,
        after: [],
        askId: 'size-ask',
        title: 'CJK boundary',
        check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'result.md') } },
        instruction,
        target: { verb: 'start', adapter: 'synthetic', place: { machine: 'synthetic', name: 'Proof', folder: run } },
      }),
    });
    return JSON.parse(reply.content[0]!.text);
  };
  await startCjk('界');
  assert.equal(deliveries.length, 1);
  const task = '界'.repeat(WORK_MESSAGE_MAX - replyMessageBodyLength(String(deliveries[0].message)) + 1);
  const exact = await startCjk(task);
  assert.equal(exact.ok, true, JSON.stringify(exact));
  assert.equal(exact.todo.state, 'doing');
  assert.equal(deliveries.length, 2);
  const exactMessage = String(deliveries[1].message);
  assert.equal(replyMessageBodyLength(exactMessage), WORK_MESSAGE_MAX);
  assert(exactMessage.includes(task), 'the exact 20,000-unit joined body must arrive whole');
  const oversized = await startCjk(`${task}界`);
  assert.equal(oversized.ok, true, JSON.stringify(oversized));
  assert.equal(oversized.todo.state, 'blocked');
  assert.match(
    oversized.todo.blockedReason,
    /^message_too_large: Reply body is 20001 UTF-16 units \((\d+) UTF-8 bytes\)/
  );
  assert.equal(deliveries.length, 2, 'an oversized start must fail before any worker send');
  evidence.exact = { state: exact.todo.state, cjkUnits: task.length, utf16: replyMessageBodyLength(exactMessage) };
  evidence.oversized = {
    state: oversized.todo.state,
    blockedReason: oversized.todo.blockedReason,
    deliveriesAfter: deliveries.length,
  };
  evidence.verified = true;
  console.log(JSON.stringify(evidence));
} finally {
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
  await app.cleanup();
}
