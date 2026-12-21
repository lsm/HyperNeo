process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import {
  createNeoOperations,
  createNeoService,
} from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { refreshNeoDriverWork } from '../../../packages/daemon/src/lib/neo/driver-refresh.ts';
import { neoLegacyFinishedAskUuids } from '../../../packages/daemon/src/lib/neo/stalled-asks.ts';
import { breakdownId, planBreakdownSteps } from '../../../packages/daemon/src/lib/neo/plan-breakdown.ts';
import { CodingPrLedgerRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/pr-ledger.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';

import { saveNeoPackPreference } from '../../../packages/daemon/src/lib/neo/preferences.ts';

const [revision, mode] = process.argv.slice(2, -1);
const run = resolve(process.argv.at(-1)!);
assert(basename(run).startsWith('hyperneo-proof-') || /^\/(private\/)?tmp\//.test(run));
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
for (const dir of ['home', 'workspace', 'bin', 'evidence'])
  mkdirSync(join(run, dir), { recursive: true });
copyFileSync('.claude/skills/verify/gh-stub.sh', join(run, 'bin/gh'));
process.env.PATH = join(run, 'bin') + ':' + process.env.PATH;
const at = Date.now(),
  realNow = Date.now;
let clock = at;
Date.now = () => clock;
const evidence: Record<string, unknown> = {
  head: revision ?? execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  checks: [],
};
const config = getConfig({
  port: 0,
  host: '127.0.0.1',
  dbPath: join(run, 'data/daemon.db'),
  workspaceRoot: join(run, 'workspace'),
});
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let service: ReturnType<typeof createNeoService> | undefined;
try {
  app = await createDaemonApp({
    config: { ...config, disableWorktrees: true, disableGoalProcessing: true },
    verbose: false,
  });
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  (evidence.ports ??= [] as number[]);
  (evidence.ports as number[]).push(app.server.port!);
  service = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
  const db = app.db.getDatabase();
  const root = 'neo:00000000-0000-4000-8000-00000000d351';
  db.prepare(
    'INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(
    root,
    'Synthetic driver',
    'general',
    join(run, 'workspace'),
    new Date(at).toISOString(),
    new Date(at).toISOString(),
    'active',
    '{}',
    '{}'
  );
  db.prepare("INSERT INTO neo_session_bindings (session_id, kind) VALUES (?, 'neo')").run(root);
  const investigation = mode === 'investigation';
  const plan = mode === 'plan';
  const typed = investigation || mode === 'design' || plan;
  const finished = (
    askId: string, todoId: string, producesFollowUp: boolean,
    deliveryScope: 'design' | 'implementation' = 'design'
  ) => {
    service!.todos.openMatter({
      id: askId,
      sessionId: root,
      projectId: null,
      originMessageId: `todo:fixture-${askId}`,
      title: askId,
      request: 'Synthetic work',
      createdAt: at,
    });
    const step = service!.todos.addTodo(
      todoId,
      askId,
      {
        title: `${askId} step`,
        doneWhen: 'Written',
        check: null,
        instruction: null,
        named: typed && !plan && producesFollowUp
          ? { workKind: investigation ? 'investigate' : 'design' } : null,
        ...(plan && producesFollowUp ? { plan: true, deliveryScope } : {}),
        ...(!typed && producesFollowUp ? { producesFollowUp: true } : {}),
      },
      at
    );
    service!.todos.updateTodo(step, { state: 'done', evidence: 'Written', finishedAt: at - 48 * 60 * 60_000 }, at);
  };
  finished('plan-ask', 'plan-step', true);
  finished('plain-ask', 'plain-step', false);
  const removedFollowUp = service.todos.addTodo(
    'removed-follow-up',
    'plan-ask',
    {
      title: 'Removed work', doneWhen: 'Done', check: null, instruction: null, named: null,
      dependsOn: ['plan-step'],
    },
    at
  );
  service.todos.updateTodo(removedFollowUp, { state: 'removed', reason: 'Obsolete' }, at);
  const unrelated = service.todos.addTodo(
    'unrelated-step',
    'plan-ask',
    {
      title: 'Later work', doneWhen: 'Done', check: null, instruction: null,
      named: typed ? { workKind: 'investigate' } : null,
      dependsOn: typed ? ['plan-step'] : [],
    },
    at
  );
  service.todos.updateTodo(unrelated, { state: 'done' }, at);
  if (typed) {
    const laterBuild = service.todos.addTodo(
      'later-build',
      'plan-ask',
      {
        title: 'Build the later change', doneWhen: 'Merged', check: null, instruction: null,
        named: { workKind: 'coding.write' }, dependsOn: ['unrelated-step'],
      },
      at
    );
    service.todos.updateTodo(laterBuild, { state: 'done' }, at);
  }
  const wakeUuid = (askId: string) =>
    neoLegacyFinishedAskUuids({
      id: askId,
      ...(db
        .prepare(`SELECT title, COALESCE((SELECT MAX(updated_at) FROM neo_todos
          WHERE matter_id = neo_matters.id), updated_at) AS since FROM neo_matters WHERE id = ?`)
        .get(askId) as { title: string; since: number }),
    })[0]!;
  let seq = 0;
  const sdk = (kind: 'user' | 'result', uuid: string, consumedSeq: number) =>
    db
      .prepare(`INSERT INTO sdk_messages
        (seq, id, session_id, message_type, sdk_message, timestamp, sdk_uuid, consumed_seq,
         is_terminal, send_status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'consumed')`)
      .run(
        ++seq,
        `m${seq}`,
        root,
        kind,
        JSON.stringify({ type: kind }),
        new Date(at + 1000 + seq).toISOString(),
        uuid,
        consumedSeq,
        kind === 'result' ? 1 : 0
      );
  for (const askId of ['plan-ask', 'plain-ask']) {
    sdk('user', wakeUuid(askId), 10 + seq);
    sdk('result', `result-${askId}`, 20 + seq);
  }
  const asks = () =>
    Object.fromEntries(
      (
        db.prepare('SELECT id, status FROM neo_matters ORDER BY id').all() as {
          id: string;
          status: string;
        }[]
      ).map((row) => [row.id, row.status])
    );
  const mailbox = () =>
    (
      db
        .prepare(
          `SELECT json_extract(payload, '$.messageUuid') AS key,
                  json_extract(payload, '$.message.message.content') AS text
             FROM job_queue WHERE queue = 'mailbox'
              AND json_extract(payload, '$.to.sessionId') = ?`
        )
        .all(root) as { key: string; text: string }[]
    ).map((row) => ({ key: row.key, text: String(row.text) }));
  await refreshNeoDriverWork(app.jobQueue, service, []);
  const settled = asks();
  (evidence.checks as unknown[]).push({ name: 'auto-settle after one refresh', rows: settled });
  assert.equal(settled['plain-ask'], 'done', 'an ordinary finished ask still settles itself');
  assert.equal(settled['plan-ask'], 'open', 'a finished plan with no follow-up stays open');
  clock += 10 * 60_000;
  await service.sweepPacks();
  await service.sweepPacks();
  const delivered = mailbox();
  (evidence.checks as unknown[]).push({ name: 'turn list after two pack sweeps', delivered });
  assert.equal(delivered.length, 1, 'two sweeps queue one turn list for Neo');
  assert(delivered[0]!.text.startsWith('# Neo attention round'));
  assert.match(
    delivered[0]!.text,
    typed
      ? /Todo "plan-ask step" \(plan-step\): .*add an implementation todo.*neo.todo.add/
      : /Todo "plan-ask step" \(plan-step\): it has no follow-up todo.*neo.todo.add/
  );
  const ops = Object.fromEntries(createNeoOperations(service).map((op) => [op.name, op]));
  const settle = ops['neo.matter.settle']!;
  const caller = { source: 'mcp' as const, sessionId: root, role: 'neo' as const };
  const refused = (await settle.execute(
    settle.inputSchema.parse({ matterId: 'plan-ask', status: 'done', outcome: 'Planned' }),
    caller
  )) as { ok: boolean; reason?: string };
  (evidence.checks as unknown[]).push({ name: 'settle done without follow-up', refused });
  assert.equal(refused.ok, false);
  assert(refused.reason?.startsWith(plan ? 'successor_missing' : 'follow_up_missing'));
  const add = ops['neo.todo.add']!;
  const build = (await add.execute(
    add.inputSchema.parse({
      title: 'Implement the change',
      instruction: 'Apply the change and record the result.',
      check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'implementation.md') } },
      named: { workKind: investigation ? 'operate' : typed ? 'coding.write' : 'general' },
      after: ['plan-step'],
      plan: false,
    }),
    caller
  )) as { ok: boolean; reason?: string; todo?: { id: string; askId: string; dependsOn: string[] } };
  assert.equal(build.ok, true, build.reason);
  assert.equal(build.todo?.askId, 'plan-ask', 'an older gap keeps the build in the original matter');
  assert.deepEqual(build.todo?.dependsOn, ['plan-step']);
  service.todos.updateTodo(service.todos.getTodo(build.todo!.id)!, { state: 'done' }, clock);
  if (typed && !investigation) {
    const next = (await add.execute(
      add.inputSchema.parse({
        title: 'Write release notes',
        instruction: 'Document the shipped change.',
        check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'release-notes.md') } },
        named: { workKind: 'coding.write' },
        after: ['plan-step'],
        plan: false,
      }),
      caller
    )) as typeof build;
    assert.equal(next.ok, true, next.reason);
    assert.notEqual(next.todo?.askId, 'plan-ask', 'a fulfilled design no longer keeps placement live');
    (evidence.checks as unknown[]).push({ name: 'follow-up placement after a coding build' });
  }
  const accepted = (await settle.execute(
    settle.inputSchema.parse({ matterId: 'plan-ask', status: 'done', outcome: 'Planned and built' }),
    caller
  )) as { ok: boolean; reason?: string };
  (evidence.checks as unknown[]).push({ name: 'settle done after a follow-up', ok: accepted.ok });
  assert.equal(accepted.ok, true, accepted.reason);
  if (investigation) {
    finished('cross-matter-ask', 'cross-matter-step', true);
    service.todos.openMatter({
      id: 'implementation-matter', parentId: 'cross-matter-ask', sessionId: root,
      projectId: null, originMessageId: null, title: 'Implementation', request: 'Build it.',
      createdAt: clock,
    });
    const child = service.todos.addTodo('child-build', 'implementation-matter', {
      title: 'Build', instruction: 'Apply the change.', doneWhen: 'Evidence recorded',
      check: null, named: { workKind: 'operate' }, dependsOn: ['cross-matter-step'],
    }, clock);
    const crossMatter = () => settle.execute(settle.inputSchema.parse({
      matterId: 'cross-matter-ask', status: 'done', outcome: 'Investigation complete',
    }), caller) as Promise<{ ok: boolean; reason?: string }>;
    const pending = await crossMatter();
    assert.equal(pending.ok, false, 'unfinished child implementation must keep the parent open');
    assert.match(pending.reason ?? '', /^follow_up_missing/);
    service.todos.updateTodo(child, { state: 'done' }, clock);
    const completed = await crossMatter();
    assert.equal(completed.ok, true, completed.reason);
    (evidence.checks as unknown[]).push({ name: 'settle after the implementation in a child matter finishes' });
  }
  if (typed) {
    finished('no-change-ask', 'no-change-step', true);
    if (investigation) {
      const remove = ops['neo.todo.remove']!;
      const removed = (await remove.execute(
        remove.inputSchema.parse({ todoId: 'no-change-step', reason: 'Skip implementation' }),
        caller
      )) as { ok: boolean; reason?: string };
      assert.equal(removed.ok, false, 'a finished investigation cannot be removed');
      assert.match(removed.reason ?? '', /noChangeNeeded.*outcome/);
      assert.equal(service.todos.getTodo('no-change-step')?.state, 'done');
      (evidence.checks as unknown[]).push({ name: 'refuse to remove a finished investigation' });
    }
    const outcome = 'The investigation found the requested behavior already works.';
    const noChange = (await settle.execute(
      settle.inputSchema.parse({
        matterId: 'no-change-ask',
        status: 'done',
        noChangeNeeded: ['no-change-step'],
        outcome,
      }),
      caller
    )) as { ok: boolean };
    const matter = service.todos.getMatter('no-change-ask');
    assert.equal(noChange.ok, investigation, 'only investigations accept no-change findings');
    assert.equal(matter?.status, investigation ? 'done' : 'open');
    if (investigation) {
      assert.equal(matter?.outcome, outcome);
    } else {
      const remove = ops['neo.todo.remove']!;
      const removed = (await remove.execute(
        remove.inputSchema.parse({ todoId: 'no-change-step', reason: 'Skip implementation' }),
        caller
      )) as { ok: boolean; reason?: string };
      assert.equal(removed.ok, false);
      assert(removed.reason?.startsWith('design_finished'));
      const dropped = (await settle.execute(
        settle.inputSchema.parse({
          matterId: 'no-change-ask',
          status: 'dropped',
          outcome: 'The human decided to stop this work.',
        }),
        caller
      )) as { ok: boolean };
      assert.equal(dropped.ok, true);
      assert.equal(service.todos.getMatter('no-change-ask')?.status, 'dropped');
    }
    (evidence.checks as unknown[]).push({
      name: 'settle with recorded no-change finding',
      mode,
      accepted: noChange.ok,
    });
  }
  if (plan) {
    for (const verificationOnly of [true, false]) {
      const askId = verificationOnly ? 'verify-only-ask' : 'managed-ask';
      const planId = verificationOnly ? 'verify-only-plan' : 'managed-plan';
      const revision = 'a'.repeat(40);
      const repo = 'synthetic/design';
      const line = { provider: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium' };
      const worker = { adapter: 'hyperneo' as const, id: 'fixture-worker' };
      service.todos.openMatter({
        id: askId, sessionId: root, projectId: null, originMessageId: `todo:fixture-${askId}`,
        title: 'Managed design', request: 'Implement after sign-off.', createdAt: clock,
      });
      saveNeoPackPreference(db, 'coding', { kind: 'global', key: '' }, 'watchedRepos', [repo], clock);
      new CodingPrLedgerRepository(db).replace(repo, [{
        repo, number: 1, title: 'Design', branch: 'design', head: revision,
        state: 'approved_green', closedAt: null,
      }], clock);
      const managed = service.todos.addTodo(planId, askId, {
        title: 'Design', instruction: 'Design the change.', doneWhen: 'Merged',
        check: { pack: 'coding', kind: 'pr_merged', params: { urls: [`https://github.com/${repo}/pull/1`] } },
        named: null, plan: true, deliveryScope: 'implementation', approvedAt: clock,
      }, clock);
      assert.equal(await service.todos.write('queueBreakdown', planId, revision, managed.updatedAt,
        'Draft implementation steps.', line, clock), true);
      const jobId = breakdownId(planId, revision);
      new NeoTodoSessionRepository(db).bind(jobId, worker, clock);
      const draft = planBreakdownSteps(jobId, planId, [{
        title: verificationOnly ? 'Verify' : 'Implement',
        instruction: verificationOnly ? 'Verify existing behavior.' : 'Build the change.',
        doneWhen: 'Evidence recorded',
        workKind: verificationOnly ? 'coding.verify' : 'coding.write',
        check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'managed.md') } }, after: [],
      }]);
      assert(draft.value);
      assert(await service.todos.write('recordBreakdown', jobId, managed.updatedAt, worker,
        draft.value, line, clock, null));
      const step = service.todos.getTodo(draft.value[0]!.id)!;
      assert.equal(step.named?.workKind, verificationOnly ? 'coding.verify' : 'coding.write');
      service.todos.updateTodo(step, { state: 'done' }, clock);
      service.todos.updateTodo(managed, { state: 'done', finishedAt: clock }, clock);
      if (verificationOnly) {
        const verification = (await settle.execute(settle.inputSchema.parse({
          matterId: askId, status: 'done', outcome: 'Verified existing behavior',
        }), caller)) as { ok: boolean; reason?: string };
        assert.equal(verification.ok, false, 'verification alone does not implement a design');
        assert.match(verification.reason ?? '', /^successor_missing/);
        (evidence.checks as unknown[]).push({ name: 'refuse to settle after a verification-only breakdown' });
        continue;
      }
      const signedBreakdown = service.todos.askQuestion('managed-signoff', askId, {
        kind: 'choice', text: 'Sign the plan', options: ['Sign'], cause: 'plan-signoff',
        todoId: planId, todos: [step.id],
        retireWhen: { pack: 'coding', kind: 'pr_merged', params: { head: revision } },
      }, clock);
      assert.equal(service.todos.answerQuestion(signedBreakdown, 'Sign', 'button', clock)?.state, 'answered');
      const extra = (await add.execute(add.inputSchema.parse({
        title: 'Add another build', instruction: 'Build a separate change.',
        check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'extra.md') } },
        named: { workKind: 'coding.write' }, after: [planId], plan: false,
      }), caller)) as typeof build;
      assert.equal(extra.ok, false, 'a signed breakdown already supplies the implementation');
      assert.match(extra.reason ?? '', /^plan_step_signed/);
      (evidence.checks as unknown[]).push({ name: 'refuse extra work on a signed breakdown' });
      const result = (await settle.execute(
        settle.inputSchema.parse({ matterId: askId, status: 'done', outcome: 'Designed and built' }),
        caller
      )) as { ok: boolean; reason?: string };
      (evidence.checks as unknown[]).push({ name: 'settle after a recorded breakdown', result });
      assert.equal(result.ok, true, result.reason);
    }

    finished('replacement-ask', 'signed-plan', true, 'implementation');
    const original = service.todos.addTodo('signed-build', 'replacement-ask', {
      title: 'Original build', instruction: 'Build the change.', doneWhen: 'Merged',
      named: { workKind: 'coding.write' }, check: null, dependsOn: ['signed-plan'],
    }, clock);
    const card = service.todos.askQuestion('signed-card', 'replacement-ask', {
      kind: 'choice', text: 'Sign the plan', options: ['Sign'], cause: 'plan-signoff',
      todoId: 'signed-plan', todos: [original.id],
      retireWhen: { pack: 'coding', kind: 'pr_merged', params: { head: revision } },
    }, clock);
    assert.equal(service.todos.answerQuestion(card, 'Sign', 'button', clock)?.state, 'answered');
    service.todos.updateTodo(service.todos.getTodo(original.id)!, {
      state: 'removed', startedAt: clock - 1000, reason: 'Superseded',
    }, clock);
    const replacement = (await add.execute(add.inputSchema.parse({
      title: 'Replace the build', instruction: 'Build the change and record evidence.',
      check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'replacement.md') } },
      named: { workKind: 'coding.write' }, after: ['signed-plan'], plan: false,
    }), caller)) as typeof build;
    assert.equal(replacement.ok, true, replacement.reason);
    assert.equal(replacement.todo?.askId, 'replacement-ask');
    service.todos.updateTodo(service.todos.getTodo(replacement.todo!.id)!, { state: 'done' }, clock);
    const replaced = (await settle.execute(settle.inputSchema.parse({
      matterId: 'replacement-ask', status: 'done', outcome: 'Replacement completed',
    }), caller)) as { ok: boolean; reason?: string };
    assert.equal(replaced.ok, true, replaced.reason);
    (evidence.checks as unknown[]).push({ name: 'replace a removed signed implementation' });
  }
  evidence.passed = true;
} catch (error) {
  evidence.error = String(error);
  throw error;
} finally {
  await service?.dispose();
  await app?.cleanup();
  Date.now = realNow;
  evidence.resourcesClosed = true;
  writeFileSync(join(run, 'evidence/result.json'), JSON.stringify(evidence, null, 2));
}
