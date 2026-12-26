import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';

const run = resolve(process.argv[2]);
const workspace = join(run, 'workspace');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(workspace, { recursive: true });
mkdirSync(join(run, 'evidence'), { recursive: true });

const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: workspace }),
    disableGoalProcessing: true,
  },
  verbose: false,
});
const sessionId = '00000000-0000-4000-8000-000000000003';
const evidence: Record<string, unknown> = {};

async function rpc(method: string, input: unknown) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'rpc.ts'), `rpc:${method}`, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: String(app.server.port) },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  await child.exited;
  return out + err;
}

const stored = () => JSON.parse(app.db.getSession(sessionId)?.processingState ?? '{}');

try {
  await app.jobProcessor.stop();
  await app.db.createSession({
    id: sessionId,
    title: 'Synthetic question',
    workspacePath: workspace,
    createdAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  const session = await app.sessionManager.getSessionAsync(sessionId, {}, false);
  assert(session);
  const hook = session.askUserQuestionHandler.createPreToolUseHook();
  const open = async (id: string) => {
    const result = hook(
      {
        session_id: sessionId,
        transcript_path: join(workspace, 'transcript.jsonl'),
        cwd: workspace,
        hook_event_name: 'PreToolUse',
        tool_name: 'AskUserQuestion',
        tool_use_id: id,
        tool_input: {
          questions: [{ question: 'Where?', header: 'Place', multiSelect: false, options: [{ label: 'Preview', description: '' }, { label: 'Staging', description: '' }] }],
        },
      },
      id,
      { signal: new AbortController().signal }
    );
    const deadline = performance.now() + 5000;
    while (stored().pendingQuestion?.toolUseId !== id) {
      assert(performance.now() < deadline, `${id} never waited for input`);
      await Bun.sleep(10);
    }
    return { result };
  };
  const settle = async (id: string, method: string, input: object) => {
    const { result } = await open(id);
    const wrong = await rpc(method, { sessionId, toolUseId: 'other', ...input });
    const reply = await rpc(method, { sessionId, toolUseId: id, ...input });
    const decision = (await result).hookSpecificOutput;
    const again = await rpc(method, { sessionId, toolUseId: id, ...input });
    await Bun.sleep(50);
    const record = app.db.getSession(sessionId)?.metadata.resolvedQuestions?.[id];
    evidence[id] = { wrong, reply, again, decision, state: stored().status, record };
    assert(wrong.includes('Tool use ID mismatch'), wrong);
    assert(reply.includes('"success": true') || reply.includes('"success":true'), reply);
    assert.equal(stored().status, 'processing');
    return { decision, again, record };
  };

  const responses = [{ questionIndex: 0, selectedLabels: ['Preview'] }];
  const answered = await settle('answer-one', 'question.respond', { responses });
  assert.equal(answered.decision?.permissionDecision, 'allow');
  assert.deepEqual((answered.decision as { updatedInput: { answers: unknown } }).updatedInput.answers, { 'Where?': 'Preview' });
  assert(answered.again.includes('Cannot respond to question'), answered.again);
  assert.equal(answered.record?.state, 'submitted');
  assert.deepEqual(answered.record?.responses, responses);
  assert.equal(answered.record?.cancelReason, undefined);

  const cancelled = await settle('cancel-one', 'question.cancel', {});
  assert.equal(cancelled.decision?.permissionDecision, 'deny');
  assert(cancelled.again.includes('Cannot cancel question'), cancelled.again);
  assert.equal(cancelled.record?.state, 'cancelled');
  assert.deepEqual(cancelled.record?.responses, []);
  assert.equal(cancelled.record?.cancelReason, 'user_cancelled');
  console.log('PASS: answer and cancel each settled the native question and recorded it.');
} finally {
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
  await app.cleanup();
}
